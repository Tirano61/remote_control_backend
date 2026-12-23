import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { io } from 'socket.io-client';
import * as request from 'supertest';
import { LOGIN_RATE_LIMIT } from '../src/auth/auth.controller';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { hashPassword } from '../src/auth/password';
import { resetAdminPassword } from '../src/auth/reset-admin-password';
import { AUTH_RATE_LIMITED } from '../src/common/client-rate-limit';
import { MAX_MESSAGE_BYTES } from '../src/config/socket-io.adapter';
import { DEVICE_LOGIN_RATE_LIMIT } from '../src/devices/auth/device-auth.controller';
import { ENROLLMENT_RATE_LIMIT } from '../src/devices/device-enrollment.controller';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { MAX_SDP_LENGTH } from '../src/signaling/dto/webrtc-sdp.dto';
import {
  EnrolledDevice,
  REVOCATION_DEVICE_JWT_SECRET,
  REVOCATION_USER_JWT_SECRET,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
} from './support/revocation-app';

/**
 * Lo que puede hacer quien NO tiene permiso, contra los modulos de produccion y
 * PostgreSQL real (docs/PRODUCTION_SECURITY_AUDIT.md).
 *
 * Las rutas no estan escritas aqui: se leen del servidor. Una nueva que se quede
 * sin `@Auth()` o `@DeviceAuth()` hace fallar estas pruebas sin que nadie las
 * toque.
 */
interface Route {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: string;
}

/** Las unicas que no piden un token. Ampliar esta lista es una decision. */
const PUBLIC_ROUTES = [
  'post /auth/login',
  'post /device-auth/login',
  'post /device-enrollment/activate',
  'get /health',
  'get /health/ready',
];

const PASSWORD = 'Abc12345';

describe('Seguridad de la API (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  let technician: Technician;
  let device: EnrolledDevice;
  let routes: Route[];

  const nameOf = ({ method, path }: Route) => `${method} ${path}`;

  /** Estado de la respuesta, junto a la ruta para que un fallo diga cual es. */
  const statusOf = async (
    route: Route,
    token?: string,
    id: string = randomUUID(),
  ): Promise<string> => {
    const pending = request(rc.http)[route.method](
      route.path.replace(':id', id),
    );
    const { status } = await (token
      ? pending.set('Authorization', `Bearer ${token}`)
      : pending);

    return `${nameOf(route)} -> ${status}`;
  };

  const protectedRoutes = () =>
    routes.filter((route) => !PUBLIC_ROUTES.includes(nameOf(route)));

  const users = () => rc.dataSource.getRepository(User);

  beforeAll(async () => {
    rc = await startRevocationApp();
    admin = await rc.seedTechnician([ValidRoles.admin]);
    technician = await rc.seedTechnician([ValidRoles.tecnico]);
    device = await rc.enrollDevice();

    const { router } = (rc.app as NestExpressApplication)
      .getHttpAdapter()
      .getInstance() as unknown as {
      router: {
        stack: {
          route?: { path: string; methods: Record<string, boolean> };
        }[];
      };
    };

    routes = router.stack.flatMap(({ route }) =>
      route
        ? Object.keys(route.methods).map((method) => ({
            method: method as Route['method'],
            path: route.path,
          }))
        : [],
    );
  });

  afterEach(() => rc.closeClients());

  afterAll(() => rc.close());

  describe('quien puede llamar a cada ruta', () => {
    it('(control) ve las rutas de verdad', () => {
      const names = routes.map(nameOf);

      expect(names.length).toBeGreaterThanOrEqual(30);
      expect(names).toEqual(
        expect.arrayContaining([
          ...PUBLIC_ROUTES,
          'post /auth/register',
          'get /remote-sessions/:id/ice-config',
        ]),
      );
    });

    it('sin token, o con uno que no vale, todas las demas responden 401', async () => {
      const encode = (part: object) =>
        Buffer.from(JSON.stringify(part)).toString('base64url');
      const payload = { id: admin.user.id };
      const tokens = [
        undefined,
        'x',
        // Caducado.
        new JwtService({ secret: REVOCATION_USER_JWT_SECRET }).sign(payload, {
          expiresIn: '-1s',
        }),
        // Sin firmar.
        `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`,
        // Firmado con otro secreto.
        new JwtService({ secret: 'otro' }).sign(payload),
      ];

      for (const token of tokens)
        for (const route of protectedRoutes())
          expect(await statusOf(route, token)).toBe(`${nameOf(route)} -> 401`);
    });

    it('cada ruta es de usuarios o de dispositivos, nunca de los dos', async () => {
      const unauthorized = (status: string) => status.endsWith('-> 401');

      for (const route of protectedRoutes()) {
        const refusals = [
          await statusOf(route, admin.token),
          await statusOf(route, device.token),
        ].filter(unauthorized);

        expect([nameOf(route), refusals.length]).toEqual([nameOf(route), 1]);
      }

      // Un token de usuario firmado con el secreto de los dispositivos tampoco.
      const crossed = new JwtService({
        secret: REVOCATION_DEVICE_JWT_SECRET,
      }).sign({ id: admin.user.id });

      await request(rc.http)
        .get('/devices')
        .set('Authorization', `Bearer ${crossed}`)
        .expect(401);
    });

    it('administrar es solo de admin: lo demas, tambien de un tecnico', async () => {
      const forbidden = async (token: string) => {
        const refused: string[] = [];

        for (const route of protectedRoutes())
          if ((await statusOf(route, token)).endsWith('-> 403'))
            refused.push(nameOf(route));

        return refused.sort();
      };

      // Si aparece una ruta nueva aqui, o falta una, es una decision.
      expect(await forbidden(technician.token)).toEqual([
        'delete /auth/users/:id',
        'delete /devices/:id',
        'get /auth/users',
        'patch /auth/users/:id',
        'patch /auth/users/:id/password',
        'patch /devices/:id',
        'post /auth/register',
        'post /devices',
        'post /devices/:id/enrollment',
      ]);
      expect(await forbidden(admin.token)).toEqual([]);
    });

    it('una cuenta sin rol de tecnico solo puede comprobar su sesion', async () => {
      const user = await rc.seedTechnician([ValidRoles.user, ValidRoles.sales]);
      const allowed: string[] = [];

      for (const route of protectedRoutes()) {
        const status = await statusOf(route, user.token);

        if (!/-> 40[13]$/.test(status)) allowed.push(status);
      }

      expect(allowed).toEqual(['get /auth/check-status -> 200']);
    });

    it('una peticion vacia nunca es un error del servidor', async () => {
      for (const route of routes)
        for (const token of [undefined, admin.token, device.token])
          expect(await statusOf(route, token)).not.toMatch(/-> 5/);
    });

    it('check-status no deja el token en la cache', async () => {
      const response = await request(rc.http)
        .get('/auth/check-status')
        .set('Authorization', `Bearer ${technician.token}`)
        .expect(200);

      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  describe('altas y roles', () => {
    const body = () => ({
      email: `${randomUUID()}@acme.com`,
      password: PASSWORD,
      fullName: 'Alguien',
      roles: [ValidRoles.admin],
    });

    const register = (token?: string) => {
      const pending = request(rc.http).post('/auth/register').send(body());

      return token ? pending.set('Authorization', `Bearer ${token}`) : pending;
    };

    it('nadie se registra solo, y ni un tecnico ni una tablet crean cuentas', async () => {
      const before = await users().count();

      await register().expect(401);
      await register(device.token).expect(401);
      await register(technician.token).expect(403);

      expect(await users().count()).toBe(before);
    });

    it('un tecnico no se da un rol, ni la edicion de cuentas los cambia', async () => {
      const patch = (token: string, changes: object) =>
        request(rc.http)
          .patch(`/auth/users/${technician.user.id}`)
          .set('Authorization', `Bearer ${token}`)
          .send(changes);

      await patch(technician.token, { isActive: true }).expect(403);
      await patch(technician.token, { roles: ['admin'] }).expect(403);
      await patch(admin.token, { isActive: true, roles: ['admin'] }).expect(
        400,
      );

      const { roles } = await users().findOneByOrFail({
        id: technician.user.id,
      });

      expect(roles).toEqual([ValidRoles.tecnico]);
    });

    it('los roles salen de PostgreSQL: ponerlos en el token no sirve', async () => {
      const token = new JwtService({ secret: REVOCATION_USER_JWT_SECRET }).sign(
        { id: technician.user.id, roles: ['admin'], isActive: true },
      );

      await register(token).expect(403);
    });

    it('cambiar la contrasena de un administrador echa a quien ya habia entrado', async () => {
      const victim = await users().save(
        users().create({
          email: `${randomUUID()}@acme.com`,
          password: hashPassword(PASSWORD),
          fullName: 'Admin',
          roles: [ValidRoles.admin],
        }),
      );
      const login = (password: string) =>
        request(rc.http)
          .post('/auth/login')
          .set('X-Forwarded-For', '203.0.113.20')
          .send({ email: victim.email, password });
      const check = (response: request.Response) =>
        request(rc.http)
          .get('/auth/check-status')
          .set(
            'Authorization',
            `Bearer ${(response.body as { token: string }).token}`,
          );

      const before = await login(PASSWORD).expect(200);
      await check(before).expect(200);

      await resetAdminPassword(users(), {
        email: victim.email,
        password: 'Nueva12345',
      });

      await check(before).expect(401);
      await login(PASSWORD).expect(401);
      await check(await login('Nueva12345').expect(200)).expect(200);
    });
  });

  describe('sesiones y solicitudes ajenas', () => {
    let owner: Technician;
    let tabletSocket: TestSocket;
    let otherTablet: EnrolledDevice;
    let requestId: string;
    let sessionId: string;

    beforeEach(async () => {
      owner = await rc.seedTechnician();
      otherTablet = await rc.enrollDevice();

      const tablet = await rc.enrollDevice();
      tabletSocket = rc.connectDevice(tablet.token);
      await tabletSocket.outcome;

      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        owner.user.id,
      );
      requestId = accepted.id;
      sessionId = await rc.createSession(owner, requestId);
    });

    it('por REST no existen: ni para otro tecnico, ni para un admin, ni para otra tablet', async () => {
      const matching = (pattern: RegExp) =>
        routes.filter(({ path }) => pattern.test(path));
      const expect404 = async (route: Route, token: string, id: string) =>
        expect(await statusOf(route, token, id)).toBe(
          `${nameOf(route)} -> 404`,
        );

      const sessions = matching(/^\/remote-sessions\/:id/);
      const deviceSessions = matching(/^\/device\/remote-sessions\/:id/);
      const deviceRequests = matching(
        /^\/support-requests\/:id\/(accept|reject|cancel)$/,
      );

      expect([sessions, deviceSessions, deviceRequests]).toMatchObject([
        { length: 4 },
        { length: 2 },
        { length: 3 },
      ]);

      for (const route of sessions) {
        await expect404(route, technician.token, sessionId);
        await expect404(route, admin.token, sessionId);
      }
      for (const route of deviceSessions)
        await expect404(route, otherTablet.token, sessionId);
      for (const route of deviceRequests)
        await expect404(route, otherTablet.token, requestId);

      // Nada de lo anterior la toco.
      expect((await rc.sessionRow(sessionId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
    });

    it('ni en el historial: un tecnico no puede pedir el de otro', async () => {
      const history = (query = '') =>
        request(rc.http)
          .get(`/remote-sessions/history?status=CONNECTING${query}`)
          .set('Authorization', `Bearer ${technician.token}`);

      await history(`&technicianId=${owner.user.id}`).expect(403);
      expect((await history().expect(200)).body).toMatchObject({ total: 0 });
    });

    it('por Socket.IO, conocer el UUID de una sesion no sirve de nada', async () => {
      const ownerSocket = rc.connectTechnician(owner.token);
      const intruders = [
        rc.connectTechnician(technician.token),
        rc.connectTechnician(admin.token),
        rc.connectDevice(otherTablet.token),
      ];
      const join = (socket: TestSocket, remoteSessionId: string) =>
        socket.emitWithAck('remote-session:join', { remoteSessionId });

      for (const { outcome } of [ownerSocket, ...intruders])
        expect(await outcome).toEqual({ connected: true });
      for (const socket of [ownerSocket, tabletSocket])
        expect(await join(socket, sessionId)).toMatchObject({ joined: true });

      for (const intruder of intruders) {
        expect(await join(intruder, sessionId)).toEqual({
          joined: false,
          error: 'UNAUTHORIZED',
        });

        // Ni con el nombre de las rooms internas, ni con un evento inventado.
        for (const room of [
          `remote-session:${sessionId}`,
          `technician:${owner.user.id}`,
          'technicians:all',
        ]) {
          intruder.client.emit('join', room);
          expect(await join(intruder, room)).toEqual({
            joined: false,
            error: 'INVALID_PAYLOAD',
          });
        }

        for (const [event, content] of [
          ['webrtc:offer', { sdp: 'v=0' }],
          ['webrtc:answer', { sdp: 'v=0' }],
          ['webrtc:ice-candidate', { candidate: 'candidate:1' }],
        ] as const)
          expect(
            await intruder.emitWithAck(event, {
              remoteSessionId: sessionId,
              ...content,
            }),
          ).toEqual({ delivered: false, error: 'NOT_JOINED' });
      }

      // (control) El tecnico de la sesion si llega a la tablet.
      expect(
        await ownerSocket.emitWithAck('webrtc:offer', {
          remoteSessionId: sessionId,
          sdp: 'legitima',
        }),
      ).toMatchObject({ delivered: true });
      await settle();

      expect(tabletSocket.received('webrtc:offer')).toEqual([
        { remoteSessionId: sessionId, from: 'TECHNICIAN', sdp: 'legitima' },
      ]);
      for (const socket of [ownerSocket, tabletSocket])
        for (const event of ['webrtc:answer', 'webrtc:ice-candidate'])
          expect(socket.received(event)).toEqual([]);
      for (const { events } of intruders)
        expect(
          [...events.keys()].filter((event) =>
            /^(webrtc|remote-session):/.test(event),
          ),
        ).toEqual([]);
    });
  });

  describe('Socket.IO', () => {
    const open = (
      namespace: string,
      auth: Record<string, unknown> = {},
    ): Promise<string> =>
      new Promise((resolve) => {
        const { port } = rc.http.address() as AddressInfo;
        const client = io(`http://127.0.0.1:${port}${namespace}`, {
          transports: ['websocket'],
          reconnection: false,
          forceNew: true,
          auth,
        });
        const done = (outcome: string) => {
          client.close();
          resolve(outcome);
        };

        client.once('connect', () => done('connected'));
        client.once('connect_error', ({ message }) => done(message));
      });

    it('sin autenticarse no se entra en ningun namespace, tampoco en el raiz', async () => {
      for (const namespace of ['/', '/devices', '/technicians'])
        for (const auth of [
          {},
          { token: 'x' },
          { token: { $ne: null } },
          { userId: admin.user.id, roles: ['admin'] },
          { deviceId: device.device.id, publicId: device.device.publicId },
        ])
          expect([namespace, auth, await open(namespace, auth)]).toEqual([
            namespace,
            auth,
            'Unauthorized',
          ]);
    });

    it('el token de una identidad no abre el namespace de la otra, ni el raiz', async () => {
      const refused = 'Unauthorized';

      expect(await open('/devices', { token: admin.token })).toBe(refused);
      expect(await open('/technicians', { token: device.token })).toBe(refused);
      expect(await open('/', { token: admin.token })).toBe(refused);

      // (control)
      expect(await open('/devices', { token: device.token })).toBe('connected');
      expect(await open('/technicians', { token: admin.token })).toBe(
        'connected',
      );
    });

    it('el servidor no reparte el cliente de Socket.IO', async () => {
      const { status } = await request(rc.http).get('/socket.io/socket.io.js');

      expect(status).toBe(400);
    });

    it('un mensaje anidado hasta agotar la pila no tira el proceso', async () => {
      const socket = rc.connectTechnician(technician.token);
      await socket.outcome;

      // A mano: `JSON.stringify` tampoco aguanta esta profundidad.
      const depth = 15_000;
      const nested = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
      const { engine } = socket.client.io as unknown as {
        engine: { write(packet: string): void };
      };

      for (const event of ['remote-session:join', 'webrtc:offer'])
        engine.write(`2/technicians,["${event}",${nested}]`);
      await settle(500);

      // El socket sigue ahi: los mensajes llegaron y se rechazaron.
      expect(
        await socket.emitWithAck('remote-session:join', {
          remoteSessionId: randomUUID(),
        }),
      ).toEqual({ joined: false, error: 'UNAUTHORIZED' });
      expect(socket.received('exception').length).toBeGreaterThan(0);
    });

    it('cabe la mayor SDP valida, y un mensaje que pasa del limite cierra la conexion', async () => {
      const socket = rc.connectTechnician(technician.token);
      await socket.outcome;

      // Saltos de linea: lo que mas ocupa al serializar de lo que lleva una SDP.
      // NOT_JOINED es que llego entera y paso la validacion de tamano.
      expect(
        await socket.emitWithAck('webrtc:offer', {
          remoteSessionId: randomUUID(),
          sdp: '\n'.repeat(MAX_SDP_LENGTH),
        }),
      ).toEqual({ delivered: false, error: 'NOT_JOINED' });

      socket.client.emit('webrtc:offer', {
        remoteSessionId: randomUUID(),
        sdp: 'v'.repeat(MAX_MESSAGE_BYTES),
      });

      expect(await socket.disconnected).toBe('transport close');
    });
  });

  describe('limite de intentos en lo que no pide token', () => {
    const attempts = async (
      path: string,
      count: number,
      ip: string,
      body: object,
    ) => {
      const statuses: Record<number, number> = {};

      for (let i = 0; i < count; i++) {
        const response = await request(rc.http)
          .post(path)
          .set('X-Forwarded-For', ip)
          .send(body);

        statuses[response.status] = (statuses[response.status] ?? 0) + 1;

        if (response.status === 429)
          expect(response.body).toMatchObject({ code: AUTH_RATE_LIMITED });
      }

      return statuses;
    };

    it.each([
      [
        '/auth/login',
        LOGIN_RATE_LIMIT.capacity,
        { email: 'nadie@acme.com', password: PASSWORD },
      ],
      [
        '/device-auth/login',
        DEVICE_LOGIN_RATE_LIMIT.capacity,
        { deviceId: randomUUID(), deviceSecret: 'x'.repeat(43) },
      ],
      [
        '/device-enrollment/activate',
        ENROLLMENT_RATE_LIMIT.capacity,
        { publicId: '000-000-000', code: '000000' },
      ],
    ])(
      '%s: %i seguidos desde una direccion, y las demas siguen entrando',
      async (path, capacity, body) => {
        const statuses = await attempts(
          path,
          capacity + 20,
          '203.0.113.9',
          body,
        );

        expect(statuses[401]).toBeGreaterThanOrEqual(capacity);
        // Mientras dura la prueba se recupera alguna ficha.
        expect(statuses[429]).toBeGreaterThanOrEqual(10);
        expect(await attempts(path, 1, '203.0.113.10', body)).toEqual({
          401: 1,
        });
      },
    );
  });
});
