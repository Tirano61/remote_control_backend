import { LogLevel } from '@nestjs/common';
import { config as loadEnv } from 'dotenv';
import { randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { FindOneOptions, FindOptionsWhere, In } from 'typeorm';
import { inspect } from 'util';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { hashPassword } from '../src/auth/password';
import { USER_PASSWORD_CHANGE_RATE_LIMIT } from '../src/auth/users/user-administration.controller';
import {
  ADMIN_PASSWORD_INVALID,
  USER_REVOCATION_INCOMPLETE,
} from '../src/auth/users/user-administration.errors';
import { AUTH_RATE_LIMITED } from '../src/common/client-rate-limit';
import { SafeConsoleLogger } from '../src/common/safe-console.logger';
import { RemoteSession } from '../src/remote-sessions/entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../src/remote-sessions/enums/remote-session-ended-by.enum';
import {
  ACTIVE_REMOTE_SESSION_STATUSES,
  RemoteSessionStatus,
} from '../src/remote-sessions/enums/remote-session-status.enum';
import { REMOTE_SESSION_CLOSED_EVENT } from '../src/remote-sessions/remote-sessions.service';
import { IdentityRevocationService } from '../src/revocation/identity-revocation.service';
import {
  REMOTE_SESSION_JOIN_EVENT,
  WEBRTC_OFFER_EVENT,
} from '../src/signaling/signaling.events';
import { SupportRequestStatus } from '../src/support-requests/enums/support-request-status.enum';
import { parkTransactions } from './support/park-transaction';
import {
  deferred,
  EnrolledDevice,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
  waitFor,
} from './support/revocation-app';

/**
 * Cambio administrativo de contrasenas (`PATCH /auth/users/:id/password`)
 * contra los modulos de produccion, PostgreSQL real (esquema temporal) y
 * clientes Socket.IO reales.
 *
 * Las cuentas tienen contrasena de verdad y sus tokens salen de
 * `POST /auth/login`: lo que se prueba es que el login, los tokens, los sockets
 * y las asistencias de la cuenta responden al cambio como dice el contrato.
 *
 * Las carreras se reproducen de forma DETERMINISTA: una transaccion real
 * detenida en un trigger con sus locks tomados (`parkTransactions`), o una
 * lectura real retenida despues de leer.
 *
 * Todo lo que el backend escribe en el log pasa por el logger de produccion
 * (`SafeConsoleLogger`, en todos los niveles) y se guarda en lugar de
 * imprimirse: la ultima prueba comprueba que no hay contrasenas, hashes,
 * tokens ni emails.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

/**
 * `SafeConsoleLogger` en todos los niveles, que guarda lo que imprimiria (ya
 * pasado por su filtro de errores de base de datos) en lugar de imprimirlo.
 */
class RecordingLogger extends SafeConsoleLogger {
  readonly lines: string[] = [];

  protected printMessages(
    messages: unknown[],
    context = '',
    logLevel: LogLevel = 'log',
    _writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
  ): void {
    for (const message of messages)
      this.lines.push(
        `${logLevel} [${context}] ${String(this.stringifyMessage(message, logLevel))}`,
      );

    // En texto (no JSON) la traza la imprime `printStackTrace`; se guarda
    // tambien aqui por si acaso.
    if (errorStack !== undefined) this.lines.push(inspect(errorStack));
  }

  protected printStackTrace(stack: string): void {
    if (stack) this.lines.push(stack);
  }
}

interface Account extends Technician {
  email: string;
  password: string;
}

interface Hold {
  reached: Promise<void>;
  release(): void;
}

interface LiveAssistance {
  tablet: EnrolledDevice;
  tabletSocket: TestSocket;
  supportRequestId: string;
  sessionId: string;
  console: TestSocket;
}

/** `true` solo si el ACK concede algo (`joined` o `delivered`). */
const granted = (ack: unknown, key: 'joined' | 'delivered'): boolean =>
  typeof ack === 'object' &&
  ack !== null &&
  (ack as Record<string, unknown>)[key] === true;

/** Direccion de origen distinta en cada llamada, como la pondria Nginx. */
const anotherClient = (): string =>
  `198.18.${randomInt(0, 256)}.${randomInt(0, 256)}`;

/** 16 caracteres: mayuscula, minuscula, numero y simbolo. */
const strongPassword = (): string =>
  `Clave-${randomUUID().replace(/-/g, '').slice(0, 8)}A1`;

describe('cambio administrativo de contrasenas (PostgreSQL + Socket.IO)', () => {
  let rc: RevocationApp;
  let recorder: RecordingLogger;
  const restorers: Array<() => void | Promise<void>> = [];

  /** Todo lo que nunca puede aparecer en un log ni en una respuesta. */
  const secrets = new Set<string>();
  /** Respuestas de `PATCH /auth/users/:id/password`. */
  const responses: request.Response[] = [];

  beforeAll(async () => {
    rc = await startRevocationApp();
    // Sin colores: se guarda el texto tal cual.
    recorder = new RecordingLogger({ colors: false });
    rc.app.useLogger(recorder);
  });

  afterEach(async () => {
    for (const restore of restorers.splice(0).reverse()) await restore();
    rc.closeClients();
    await settle(100);
  });

  afterAll(async () => {
    await rc?.close();
  });

  // ---------------------------------------------------------------------------
  // Cuentas, peticiones y comprobaciones
  // ---------------------------------------------------------------------------

  const users = () => rc.dataSource.getRepository(User);

  const login = (email: string, password: string) =>
    request(rc.http)
      .post('/auth/login')
      .set('X-Forwarded-For', anotherClient())
      .send({ email, password })
      .then((response) => response);

  const loginToken = async (email: string, password: string) => {
    const response = await login(email, password);
    expect(response.status).toBe(200);

    const { token } = response.body as { token: string };
    secrets.add(token);

    return token;
  };

  /** Cuenta con contrasena real; su token sale del login de verdad. */
  const seedAccount = async (
    roles: ValidRoles[] = [ValidRoles.tecnico],
  ): Promise<Account> => {
    const password = strongPassword();
    const email = `cuenta-${randomUUID()}@test.local`;
    secrets.add(password);
    secrets.add(email);

    const user = await users().save(
      users().create({
        email,
        password: hashPassword(password),
        fullName: 'Cuenta con contrasena',
        isActive: true,
        roles,
      }),
    );

    return { user, email, password, token: await loginToken(email, password) };
  };

  /** Body valido con una contrasena nueva, que queda registrada como secreto. */
  const bodyFor = (actor: Account, newPassword = strongPassword()) => {
    secrets.add(newPassword);

    return { newPassword, adminPassword: actor.password };
  };

  /**
   * `PATCH /auth/users/:id/password`. `.then` la envia YA: supertest no la
   * envia hasta que alguien la espera, y las carreras necesitan que este en
   * vuelo antes de seguir.
   */
  const changePassword = (
    token: string | null,
    userId: string,
    body: object,
    ip = anotherClient(),
  ): Promise<request.Response> => {
    const call = request(rc.http)
      .patch(`/auth/users/${userId}/password`)
      .set('X-Forwarded-For', ip);

    if (token) call.set('Authorization', `Bearer ${token}`);

    return call.send(body).then((response) => {
      responses.push(response);
      return response;
    });
  };

  const checkStatus = (token: string) =>
    request(rc.http)
      .get('/auth/check-status')
      .set('Authorization', `Bearer ${token}`)
      .then((response) => response);

  const patchUser = (token: string, userId: string, isActive: boolean) =>
    request(rc.http)
      .patch(`/auth/users/${userId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isActive })
      .then((response) => response);

  /** La fila entera, hash incluido. */
  const accountRow = (id: string) =>
    users().findOneOrFail({
      where: { id },
      select: {
        id: true,
        email: true,
        password: true,
        fullName: true,
        isActive: true,
        roles: true,
        tokenVersion: true,
        created_at: true,
        updated_at: true,
      },
    });

  /** La cuenta no cambio en nada, y sigue entrando con su contrasena. */
  const expectUntouched = async (account: Account, before: User) => {
    expect(await accountRow(account.user.id)).toEqual(before);
    expect((await checkStatus(account.token)).status).toBe(200);
  };

  /** Solo cambiaron el hash y la generacion: nada mas de la cuenta. */
  const expectOnlyPasswordChanged = async (
    before: User,
    newPassword: string,
    generations = 1,
  ) => {
    const after = await accountRow(before.id);

    expect(after.password).toMatch(/^\$2b\$10\$/);
    expect(after.password).not.toBe(before.password);
    expect(after.tokenVersion).toBe(before.tokenVersion + generations);
    expect({
      ...after,
      password: before.password,
      tokenVersion: before.tokenVersion,
      updated_at: before.updated_at,
    }).toEqual(before);

    secrets.add(after.password);
    expect((await login(before.email, newPassword)).status).toBe(
      after.isActive ? 200 : 401,
    );
  };

  const connectedTechnician = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectTechnician(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await settle(50);
    return socket;
  };

  const connectedDevice = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectDevice(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await waitFor(
      () => socket.received('device:connected').length > 0,
      'device:connected',
    );
    return socket;
  };

  const expectHandshakeRefused = async (token: string) => {
    expect(await rc.connectTechnician(token).outcome).toEqual({
      connected: false,
      code: undefined,
      message: 'Unauthorized',
    });
  };

  const join = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(REMOTE_SESSION_JOIN_EVENT, { remoteSessionId });

  const offer = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(WEBRTC_OFFER_EVENT, {
      remoteSessionId,
      sdp: 'v=0 offer-de-prueba',
    });

  /** Tablet ONLINE, sesion creada por REST, consola y tablet unidas. */
  const liveAssistance = async (
    technician: Technician,
    { active = false } = {},
  ): Promise<LiveAssistance> => {
    const tablet = await rc.enrollDevice();
    secrets.add(tablet.token);
    secrets.add(tablet.deviceSecret);
    const tabletSocket = await connectedDevice(tablet.token);
    const supportRequest = await rc.seedAcceptedRequest(
      tablet.device.id,
      technician.user.id,
    );
    const sessionId = await rc.createSession(technician, supportRequest.id);

    const console = await connectedTechnician(technician.token);
    expect(granted(await join(console, sessionId), 'joined')).toBe(true);
    expect(granted(await join(tabletSocket, sessionId), 'joined')).toBe(true);

    if (active)
      await request(rc.http)
        .post(`/remote-sessions/${sessionId}/activate`)
        .set('Authorization', `Bearer ${technician.token}`)
        .expect(200);

    return {
      tablet,
      tabletSocket,
      supportRequestId: supportRequest.id,
      sessionId,
      console,
    };
  };

  const liveSessionsOf = (technicianId: string) =>
    rc.dataSource.getRepository(RemoteSession).countBy({
      technicianId,
      status: In([...ACTIVE_REMOTE_SESSION_STATUSES]),
    });

  const isOnline = async (token: string, deviceId: string) => {
    const response = await request(rc.http)
      .get(`/devices/${deviceId}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    return (response.body as { isOnline: boolean }).isOnline;
  };

  // ---------------------------------------------------------------------------
  // Retenciones deterministas
  // ---------------------------------------------------------------------------

  /** Detiene en un trigger toda transaccion que escriba `column` en `users`. */
  const park = async (column: string) => {
    const parked = await parkTransactions(rc, 'users', column);

    restorers.push(async () => {
      await parked.release();
      await parked.drop();
    });

    return parked;
  };

  const lockWaiters = (count: number) =>
    waitFor(
      async () => (await rc.lockWaiters()) >= count,
      `${count} transaccion(es) esperando un lock`,
    );

  /**
   * Retiene el resultado de la PROXIMA lectura `method` del repositorio de
   * usuarios que cumpla `matches`: la consulta ya respondio (vio el estado
   * anterior) y quien la hizo todavia no siguio.
   */
  const holdUserRead = (
    method: 'findOne' | 'findOneBy',
    matches: (options: unknown) => boolean,
  ): Hold => {
    const repository = users();
    const real = repository[method].bind(repository) as (
      options: unknown,
    ) => Promise<User | null>;
    const reached = deferred();
    const gate = deferred();
    let armed = true;

    const spy = jest
      .spyOn(repository, method as 'findOne')
      .mockImplementation(async (options: unknown) => {
        const result = await real(options);

        if (!armed || !matches(options)) return result;

        armed = false;
        reached.resolve();
        await gate.promise;
        return result;
      });

    restorers.push(() => spy.mockRestore());
    // Si la prueba falla con la lectura retenida, se suelta al terminar.
    restorers.push(() => gate.resolve());

    return { reached: reached.promise, release: () => gate.resolve() };
  };

  // ---------------------------------------------------------------------------
  // A-D: a quien se le puede poner una contrasena
  // ---------------------------------------------------------------------------

  describe('A-D, K, L: un admin cambia la contrasena', () => {
    it('A, K, L: de un tecnico: 204 sin cuerpo; la anterior ya no entra, la nueva si; nada mas cambia', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const before = await accountRow(technician.user.id);
      const body = bodyFor(admin);

      const response = await changePassword(
        admin.token,
        technician.user.id,
        body,
      );

      expect(response.status).toBe(204);
      expect(response.text).toBe('');
      expect(response.headers['content-type']).toBeUndefined();

      await expectOnlyPasswordChanged(before, body.newPassword);
      expect((await login(technician.email, technician.password)).status).toBe(
        401,
      );

      // Con la nueva entra y trabaja como antes: mismos roles.
      const fresh = await loginToken(technician.email, body.newPassword);
      const status = await checkStatus(fresh);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({
        id: technician.user.id,
        roles: [ValidRoles.tecnico],
        isActive: true,
      });
    });

    it('B: de otro administrador: pierde sus tokens y vuelve a administrar con la nueva; el que actua sigue', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const other = await seedAccount([ValidRoles.admin]);
      const before = await accountRow(other.user.id);
      const body = bodyFor(admin);

      expect(
        (await changePassword(admin.token, other.user.id, body)).status,
      ).toBe(204);

      await expectOnlyPasswordChanged(before, body.newPassword);
      expect((await checkStatus(other.token)).status).toBe(401);

      const fresh = await loginToken(other.email, body.newPassword);
      await request(rc.http)
        .get('/auth/users')
        .set('Authorization', `Bearer ${fresh}`)
        .expect(200);

      expect((await checkStatus(admin.token)).status).toBe(200);
    });

    it('C: la suya: 204, y su token y sus sockets dejan de valer; tiene que entrar con la nueva', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const socket = await connectedTechnician(admin.token);
      const before = await accountRow(admin.user.id);
      const body = bodyFor(admin);

      const response = await changePassword(admin.token, admin.user.id, body);

      expect(response.status).toBe(204);
      await expectOnlyPasswordChanged(before, body.newPassword);

      expect(await socket.disconnected).toBe('io server disconnect');
      expect((await checkStatus(admin.token)).status).toBe(401);
      await request(rc.http)
        .get('/auth/users')
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(401);
      expect((await login(admin.email, admin.password)).status).toBe(401);

      // Repetir con el token anterior ya no se puede.
      expect(
        (await changePassword(admin.token, admin.user.id, bodyFor(admin)))
          .status,
      ).toBe(401);

      const fresh = await loginToken(admin.email, body.newPassword);
      await request(rc.http)
        .get('/auth/users')
        .set('Authorization', `Bearer ${fresh}`)
        .expect(200);
      await connectedTechnician(fresh);
    });

    it('D: de una cuenta inactiva: sigue inactiva; al reactivarla entra con la nueva y no con la anterior', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      expect(
        (await patchUser(admin.token, technician.user.id, false)).status,
      ).toBe(200);
      const before = await accountRow(technician.user.id);
      expect(before.isActive).toBe(false);
      const body = bodyFor(admin);

      expect(
        (await changePassword(admin.token, technician.user.id, body)).status,
      ).toBe(204);

      // Inactiva: ni con la nueva entra.
      await expectOnlyPasswordChanged(before, body.newPassword);
      expect((await accountRow(technician.user.id)).isActive).toBe(false);

      expect(
        (await patchUser(admin.token, technician.user.id, true)).status,
      ).toBe(200);
      expect((await login(technician.email, technician.password)).status).toBe(
        401,
      );
      expect((await login(technician.email, body.newPassword)).status).toBe(
        200,
      );
    });

    it('una cuenta sin rol de tecnico (sales, user) tambien', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const sales = await seedAccount([ValidRoles.sales, ValidRoles.user]);
      const before = await accountRow(sales.user.id);
      const body = bodyFor(admin);

      expect(
        (await changePassword(admin.token, sales.user.id, body)).status,
      ).toBe(204);

      await expectOnlyPasswordChanged(before, body.newPassword);
    });
  });

  // ---------------------------------------------------------------------------
  // E-J: quien no puede y que no se acepta
  // ---------------------------------------------------------------------------

  describe('E-J: rechazos, sin cambiar nada', () => {
    let admin: Account;
    let target: Account;
    let before: User;

    beforeEach(async () => {
      admin = await seedAccount([ValidRoles.admin]);
      target = await seedAccount();
      before = await accountRow(target.user.id);
    });

    it('E: un tecnico no cambia la de otro, ni la de un admin, ni la suya: 403', async () => {
      const technician = await seedAccount();

      for (const id of [target.user.id, admin.user.id, technician.user.id])
        expect(
          (await changePassword(technician.token, id, bodyFor(technician)))
            .status,
        ).toBe(403);

      await expectUntouched(target, before);
      expect((await login(technician.email, technician.password)).status).toBe(
        200,
      );
    });

    it('E: tampoco sales ni user', async () => {
      const other = await seedAccount([ValidRoles.sales, ValidRoles.user]);

      expect(
        (await changePassword(other.token, target.user.id, bodyFor(other)))
          .status,
      ).toBe(403);
      await expectUntouched(target, before);
    });

    it('F: sin autenticacion, o con un token que no vale: 401', async () => {
      for (const token of [null, 'x', `${admin.token}x`])
        expect(
          (await changePassword(token, target.user.id, bodyFor(admin))).status,
        ).toBe(401);

      await expectUntouched(target, before);
    });

    it('G: con un Device JWT: 401', async () => {
      const tablet = await rc.enrollDevice();
      secrets.add(tablet.token);
      secrets.add(tablet.deviceSecret);

      expect(
        (await changePassword(tablet.token, target.user.id, bodyFor(admin)))
          .status,
      ).toBe(401);
      await expectUntouched(target, before);
    });

    it('H: usuario inexistente: 404; un id que no es UUID: 400', async () => {
      expect(
        (await changePassword(admin.token, randomUUID(), bodyFor(admin)))
          .status,
      ).toBe(404);
      expect(
        (await changePassword(admin.token, 'no-es-un-uuid', bodyFor(admin)))
          .status,
      ).toBe(400);
      expect((await checkStatus(admin.token)).status).toBe(200);
    });

    it('I: contrasena del admin incorrecta: 403 ADMIN_PASSWORD_INVALID; la cuenta, sus sockets y la sesion del admin siguen igual', async () => {
      const socket = await connectedTechnician(target.token);

      for (const adminPassword of ['Incorrecta123', target.password, 'a']) {
        const response = await changePassword(admin.token, target.user.id, {
          newPassword: strongPassword(),
          adminPassword,
        });

        expect(response.status).toBe(403);
        expect(response.body).toEqual({
          statusCode: 403,
          code: ADMIN_PASSWORD_INVALID,
          message: 'The administrator password is not valid',
          error: 'Forbidden',
        });
      }

      await settle();
      await expectUntouched(target, before);
      expect(socket.client.connected).toBe(true);
      expect((await login(target.email, target.password)).status).toBe(200);
      // La sesion del admin no termina por equivocarse.
      expect((await checkStatus(admin.token)).status).toBe(200);
    });

    it('J: contrasena nueva invalida, o cuerpo invalido: 400', async () => {
      const valid = bodyFor(admin);

      for (const body of [
        { ...valid, newPassword: 'Corta1234' },
        { ...valid, newPassword: `Ab1${'x'.repeat(48)}` },
        { ...valid, newPassword: 'sinmayuscula123' },
        { ...valid, newPassword: 'SINMINUSCULA123' },
        { ...valid, newPassword: 'SinNumeroNiSimbolo' },
        { ...valid, newPassword: 12345678901 },
        { newPassword: valid.newPassword },
        { adminPassword: valid.adminPassword },
        { ...valid, adminPassword: '' },
        { ...valid, email: 'otro@test.local' },
        { ...valid, roles: [ValidRoles.admin] },
        { ...valid, isActive: false },
        { ...valid, userId: admin.user.id },
        [valid],
      ])
        expect(
          (await changePassword(admin.token, target.user.id, body)).status,
        ).toBe(400);

      await expectUntouched(target, before);
    });
  });

  // ---------------------------------------------------------------------------
  // M-P: lo que pierde la cuenta y lo que conserva el admin
  // ---------------------------------------------------------------------------

  describe('M-P: revocacion', () => {
    it('M: todos sus JWT anteriores (el del login y uno renovado) dejan de valer, y check-status no los renueva', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const renewed = (await checkStatus(technician.token)).body as {
        token: string;
      };
      secrets.add(renewed.token);
      const second = await loginToken(technician.email, technician.password);

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);

      for (const token of [technician.token, renewed.token, second]) {
        expect((await checkStatus(token)).status).toBe(401);
        await request(rc.http)
          .get('/remote-sessions/current')
          .set('Authorization', `Bearer ${token}`)
          .expect(401);
      }
    });

    it('N: sus sockets (dos pestanas) se cierran antes del 204; reconectar con el token anterior falla, con el nuevo entra', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const tabs = [
        await connectedTechnician(technician.token),
        await connectedTechnician(technician.token),
      ];
      const body = bodyFor(admin);

      expect(
        (await changePassword(admin.token, technician.user.id, body)).status,
      ).toBe(204);

      for (const tab of tabs)
        expect(await tab.disconnected).toBe('io server disconnect');

      await expectHandshakeRefused(technician.token);

      const fresh = await loginToken(technician.email, body.newPassword);
      await connectedTechnician(fresh);
    });

    it('O: durante una asistencia ACTIVE: CLOSED por SYSTEM, solicitud COMPLETED, la tablet avisada y ONLINE; nada vuelve con la contrasena nueva', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const live = await liveAssistance(technician, { active: true });
      const body = bodyFor(admin);

      expect(
        (await changePassword(admin.token, technician.user.id, body)).status,
      ).toBe(204);

      // La sesion y su solicitud, cerradas en la misma transaccion.
      const session = await rc.sessionRow(live.sessionId);
      expect(session.status).toBe(RemoteSessionStatus.CLOSED);
      expect(session.endedBy).toBe(RemoteSessionEndedBy.SYSTEM);
      const supportRequest = await rc.requestRow(live.supportRequestId);
      expect(supportRequest.status).toBe(SupportRequestStatus.COMPLETED);
      expect(supportRequest.closedAt?.getTime()).toBe(
        session.endedAt?.getTime(),
      );
      expect(await liveSessionsOf(technician.user.id)).toBe(0);

      // La consola recibe el cierre y despues la desconexion.
      expect(await live.console.disconnected).toBe('io server disconnect');
      expect(live.console.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
        {
          remoteSessionId: live.sessionId,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);

      // La tablet: el cierre una vez, y sigue conectada y ONLINE.
      await settle();
      expect(live.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
        {
          remoteSessionId: live.sessionId,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);
      expect(live.tabletSocket.client.connected).toBe(true);
      expect(await isOnline(admin.token, live.tablet.device.id)).toBe(true);

      // El socket viejo no puede senalizar.
      expect(
        granted(await offer(live.console, live.sessionId), 'delivered'),
      ).toBe(false);
      expect(live.tabletSocket.received(WEBRTC_OFFER_EVENT)).toEqual([]);

      // Con la contrasena nueva vuelve a entrar, pero la sesion cerrada no
      // vuelve: hace falta otra solicitud aceptada en la tablet.
      const fresh = await loginToken(technician.email, body.newPassword);
      const console = await connectedTechnician(fresh);
      expect(granted(await join(console, live.sessionId), 'joined')).toBe(
        false,
      );

      const another = await rc.seedAcceptedRequest(
        live.tablet.device.id,
        technician.user.id,
      );
      const created = await rc.createSession(
        { user: technician.user, token: fresh },
        another.id,
      );
      expect((await rc.sessionRow(created)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
    });

    it('O: una sesion CONNECTING tambien se cierra; la de otro tecnico no se toca', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const other = await seedAccount();
      const live = await liveAssistance(technician);
      const untouched = await liveAssistance(other, { active: true });

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);

      const session = await rc.sessionRow(live.sessionId);
      expect(session.status).toBe(RemoteSessionStatus.CLOSED);
      expect(session.endedBy).toBe(RemoteSessionEndedBy.SYSTEM);

      await settle();
      expect((await rc.sessionRow(untouched.sessionId)).status).toBe(
        RemoteSessionStatus.ACTIVE,
      );
      expect(untouched.console.client.connected).toBe(true);
      expect(untouched.console.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual(
        [],
      );
      expect((await checkStatus(other.token)).status).toBe(200);
    });

    it('P: el admin que cambia la de otro conserva su token, su socket y su propia asistencia', async () => {
      const admin = await seedAccount([ValidRoles.admin, ValidRoles.tecnico]);
      const own = await liveAssistance(admin, { active: true });
      const technician = await seedAccount();
      const adminBefore = await accountRow(admin.user.id);

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);

      await settle();
      expect(await accountRow(admin.user.id)).toEqual(adminBefore);
      expect((await checkStatus(admin.token)).status).toBe(200);
      await request(rc.http)
        .get('/auth/users')
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(200);

      expect(own.console.client.connected).toBe(true);
      expect(own.console.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([]);
      expect((await rc.sessionRow(own.sessionId)).status).toBe(
        RemoteSessionStatus.ACTIVE,
      );
      expect(
        granted(await offer(own.console, own.sessionId), 'delivered'),
      ).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Q, T y carreras con el login, check-status, el handshake y la creacion
  // ---------------------------------------------------------------------------

  describe('Q, T: concurrencia (deterministica)', () => {
    it('Q: dos admins cambian la misma cuenta a la vez: el segundo espera al lock; los dos 204, gana el ultimo y la generacion avanza dos veces', async () => {
      const first = await seedAccount([ValidRoles.admin]);
      const second = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const before = await accountRow(technician.user.id);
      const firstBody = bodyFor(first);
      const secondBody = bodyFor(second);

      const parked = await park('password');
      const firstChange = changePassword(
        first.token,
        technician.user.id,
        firstBody,
      );
      await lockWaiters(1);

      const secondChange = changePassword(
        second.token,
        technician.user.id,
        secondBody,
      );
      await lockWaiters(2);

      await parked.release();

      expect((await firstChange).status).toBe(204);
      expect((await secondChange).status).toBe(204);

      const after = await accountRow(technician.user.id);
      expect(after.tokenVersion).toBe(before.tokenVersion + 2);
      secrets.add(after.password);
      expect(
        (await login(technician.email, firstBody.newPassword)).status,
      ).toBe(401);
      expect(
        (await login(technician.email, secondBody.newPassword)).status,
      ).toBe(200);
    });

    it('Q: dos admins se cambian la contrasena el uno al otro a la vez: el segundo ya no esta autorizado (401) y solo se aplica la primera', async () => {
      const a = await seedAccount([ValidRoles.admin]);
      const b = await seedAccount([ValidRoles.admin]);
      const aBefore = await accountRow(a.user.id);
      const toB = bodyFor(a);
      const toA = bodyFor(b);

      const parked = await park('password');
      const first = changePassword(a.token, b.user.id, toB);
      await lockWaiters(1);

      // Su comprobacion previa lee lo confirmado (b sigue igual) y pasa; la
      // transaccion espera la fila de b.
      const second = changePassword(b.token, a.user.id, toA);
      await lockWaiters(2);

      await parked.release();

      expect((await first).status).toBe(204);
      expect((await second).status).toBe(401);

      expect(await accountRow(a.user.id)).toEqual(aBefore);
      expect((await login(a.email, a.password)).status).toBe(200);
      expect((await login(b.email, toB.newPassword)).status).toBe(200);
    });

    it('T: el admin es desactivado mientras cambia una contrasena: su transaccion espera a la desactivacion y responde 401; la cuenta no cambia', async () => {
      const actor = await seedAccount([ValidRoles.admin]);
      const other = await seedAccount([ValidRoles.admin]);
      const target = await seedAccount();
      const socket = await connectedTechnician(target.token);
      const before = await accountRow(target.user.id);

      const parked = await park('isActive');
      const deactivation = patchUser(other.token, actor.user.id, false);
      await lockWaiters(1);

      const change = changePassword(
        actor.token,
        target.user.id,
        bodyFor(actor),
      );
      await lockWaiters(2);

      await parked.release();

      expect((await deactivation).status).toBe(200);
      expect((await change).status).toBe(401);

      await settle();
      await expectUntouched(target, before);
      expect(socket.client.connected).toBe(true);
    });

    it('T: el admin pierde el rol entre su comprobacion y el lock: 403 y la cuenta no cambia', async () => {
      const actor = await seedAccount([ValidRoles.admin]);
      const target = await seedAccount();
      const before = await accountRow(target.user.id);

      // La lectura de la comprobacion previa (con el hash del admin).
      const hold = holdUserRead(
        'findOne',
        (options) =>
          (options as FindOneOptions<User>).select !== undefined &&
          ((options as FindOneOptions<User>).where as FindOptionsWhere<User>)
            ?.id === actor.user.id,
      );

      const change = changePassword(
        actor.token,
        target.user.id,
        bodyFor(actor),
      );
      await hold.reached;

      // Fuera del backend (no hay endpoint para roles): se confirma antes de
      // que la transaccion bloquee su fila.
      await users().update(
        { id: actor.user.id },
        { roles: [ValidRoles.tecnico] },
      );
      hold.release();

      expect((await change).status).toBe(403);
      await expectUntouched(target, before);
    });

    it('T: su propia contrasena cambia mientras cambia la de otro, con el token de antes: 401 y la otra cuenta no cambia', async () => {
      const actor = await seedAccount([ValidRoles.admin]);
      const target = await seedAccount();
      const before = await accountRow(target.user.id);
      const own = bodyFor(actor);

      const parked = await park('password');
      const ownChange = changePassword(actor.token, actor.user.id, own);
      await lockWaiters(1);

      const otherChange = changePassword(
        actor.token,
        target.user.id,
        bodyFor(actor),
      );
      await lockWaiters(2);

      await parked.release();

      expect((await ownChange).status).toBe(204);
      expect((await otherChange).status).toBe(401);
      await expectUntouched(target, before);
    });

    it('login en vuelo con la contrasena anterior: si leyo el hash antes del commit responde 200, pero su token ya no vale', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();

      const hold = holdUserRead(
        'findOne',
        (options) =>
          ((options as FindOneOptions<User>).where as FindOptionsWhere<User>)
            ?.email === technician.email,
      );
      const inFlight = login(technician.email, technician.password);
      await hold.reached;

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);
      hold.release();

      const response = await inFlight;
      expect(response.status).toBe(200);
      const { token } = response.body as { token: string };
      secrets.add(token);

      expect((await checkStatus(token)).status).toBe(401);
      await expectHandshakeRefused(token);
      // Y despues del commit la anterior ya no entra.
      expect((await login(technician.email, technician.password)).status).toBe(
        401,
      );
    });

    it('check-status en vuelo: el token renovado sale de la generacion anterior y no vale', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();

      const hold = holdUserRead(
        'findOneBy',
        (options) =>
          (options as FindOptionsWhere<User>).id === technician.user.id,
      );
      const inFlight = checkStatus(technician.token);
      await hold.reached;

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);
      hold.release();

      const response = await inFlight;
      expect(response.status).toBe(200);
      const { token } = response.body as { token: string };
      secrets.add(token);

      expect((await checkStatus(token)).status).toBe(401);
    });

    it('handshake en vuelo que ya leyo la cuenta: la barrera lo rechaza', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();

      const hold = holdUserRead(
        'findOneBy',
        (options) =>
          (options as FindOptionsWhere<User>).id === technician.user.id,
      );
      const socket = rc.connectTechnician(technician.token);
      await hold.reached;

      expect(
        (await changePassword(admin.token, technician.user.id, bodyFor(admin)))
          .status,
      ).toBe(204);
      hold.release();

      expect(await socket.outcome).toEqual({
        connected: false,
        code: undefined,
        message: 'Unauthorized',
      });
    });

    it('POST /remote-sessions en vuelo con el token anterior: espera al lock de la cuenta y responde 401; no queda ninguna sesion viva', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const tablet = await rc.enrollDevice();
      secrets.add(tablet.token);
      secrets.add(tablet.deviceSecret);
      await connectedDevice(tablet.token);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );

      const parked = await park('password');
      const change = changePassword(
        admin.token,
        technician.user.id,
        bodyFor(admin),
      );
      await lockWaiters(1);

      const creation = request(rc.http)
        .post('/remote-sessions')
        .set('Authorization', `Bearer ${technician.token}`)
        .send({ supportRequestId: accepted.id })
        .then((response) => response);
      await lockWaiters(2);

      await parked.release();

      expect((await change).status).toBe(204);
      expect((await creation).status).toBe(401);
      expect(await liveSessionsOf(technician.user.id)).toBe(0);
      expect((await rc.requestRow(accepted.id)).status).toBe(
        SupportRequestStatus.ACCEPTED,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // R: limite de intentos
  // ---------------------------------------------------------------------------

  describe('R: limite de intentos', () => {
    const { capacity } = USER_PASSWORD_CHANGE_RATE_LIMIT;

    it('10 intentos seguidos desde una direccion; despues 429 AUTH_RATE_LIMITED sin comprobar nada, aunque la contrasena sea buena; otra direccion sigue', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const target = await seedAccount();
      const before = await accountRow(target.user.id);
      const ip = '203.0.113.151';

      for (let i = 0; i < capacity; i++) {
        const response = await changePassword(
          admin.token,
          target.user.id,
          { newPassword: strongPassword(), adminPassword: `Mala-${i}Clave` },
          ip,
        );
        expect([response.status, response.body]).toEqual([
          403,
          expect.objectContaining({ code: ADMIN_PASSWORD_INVALID }),
        ]);
      }

      const limited = await changePassword(
        admin.token,
        target.user.id,
        bodyFor(admin),
        ip,
      );
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({
        statusCode: 429,
        code: AUTH_RATE_LIMITED,
        message: 'Too many attempts',
      });
      expect(
        (limited.body as { retryAfterSeconds: number }).retryAfterSeconds,
      ).toBeGreaterThanOrEqual(1);
      await expectUntouched(target, before);

      const body = bodyFor(admin);
      expect(
        (
          await changePassword(
            admin.token,
            target.user.id,
            body,
            '203.0.113.152',
          )
        ).status,
      ).toBe(204);
      expect((await login(target.email, body.newPassword)).status).toBe(200);
    });

    it('sin token o sin rol no se gasta el cupo: siempre 401/403, y el admin sigue entrando desde esa direccion', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const ip = '203.0.113.153';

      for (let i = 0; i < capacity * 2; i++) {
        expect(
          (await changePassword(null, technician.user.id, bodyFor(admin), ip))
            .status,
        ).toBe(401);
        expect(
          (
            await changePassword(
              technician.token,
              admin.user.id,
              bodyFor(technician),
              ip,
            )
          ).status,
        ).toBe(403);
      }

      expect(
        (
          await changePassword(
            admin.token,
            technician.user.id,
            bodyFor(admin),
            ip,
          )
        ).status,
      ).toBe(204);
    });
  });

  // ---------------------------------------------------------------------------
  // Fallos
  // ---------------------------------------------------------------------------

  describe('fallos', () => {
    it('PostgreSQL falla al escribir: 500 sin codigo y nada cambia (contrasena, generacion, sesion, sockets)', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const live = await liveAssistance(technician, { active: true });
      const before = await accountRow(technician.user.id);

      const name = `fail_password_${randomInt(0, 1_000_000)}`;
      const fn = `"${rc.schema}"."${name}"`;
      await rc.dataSource.query(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'fallo provocado por la prueba';
        END $$`);
      await rc.dataSource.query(`
        CREATE TRIGGER "${name}" BEFORE UPDATE OF "password"
          ON "${rc.schema}"."users" FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      restorers.push(async () => {
        await rc.dataSource.query(
          `DROP TRIGGER IF EXISTS "${name}" ON "${rc.schema}"."users"`,
        );
        await rc.dataSource.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      });

      const response = await changePassword(
        admin.token,
        technician.user.id,
        bodyFor(admin),
      );

      expect(response.status).toBe(500);
      expect(response.body).not.toHaveProperty('code');

      await settle();
      await expectUntouched(technician, before);
      expect((await rc.sessionRow(live.sessionId)).status).toBe(
        RemoteSessionStatus.ACTIVE,
      );
      expect(live.console.client.connected).toBe(true);
      expect(live.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual(
        [],
      );

      // El error se registro (control), sin el hash que llevaba la sentencia.
      expect(recorder.lines.join('\n')).toContain(
        'fallo provocado por la prueba',
      );
    });

    it('falla un paso de la revocacion despues del commit: 500 USER_REVOCATION_INCOMPLETE con la contrasena cambiada; repetir la completa', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();
      const socket = await connectedTechnician(technician.token);
      const before = await accountRow(technician.user.id);

      let failing = true;
      const unsubscribe = rc.app
        .get(IdentityRevocationService)
        .subscribe(() => {
          if (failing) throw new Error('paso de revocacion que falla');
        });
      restorers.push(() => {
        unsubscribe();
      });

      const body = bodyFor(admin);
      const response = await changePassword(
        admin.token,
        technician.user.id,
        body,
      );

      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({ code: USER_REVOCATION_INCOMPLETE });
      await expectOnlyPasswordChanged(before, body.newPassword);
      // Los demas pasos se aplicaron: el socket ya esta cerrado.
      expect(await socket.disconnected).toBe('io server disconnect');

      failing = false;
      const again = bodyFor(admin);

      expect(
        (await changePassword(admin.token, technician.user.id, again)).status,
      ).toBe(204);
      expect((await login(technician.email, again.newPassword)).status).toBe(
        200,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // S: nada sensible en logs ni en respuestas (la ultima: lo ve todo)
  // ---------------------------------------------------------------------------

  describe('S: logs y respuestas', () => {
    it('cada cambio queda en el log con quien, sobre quien y cuando; los intentos fallidos tambien', async () => {
      const admin = await seedAccount([ValidRoles.admin]);
      const technician = await seedAccount();

      await changePassword(admin.token, technician.user.id, {
        newPassword: strongPassword(),
        adminPassword: 'Incorrecta123',
      });
      await changePassword(admin.token, technician.user.id, bodyFor(admin));

      const audit = recorder.lines.filter(
        (line) =>
          line.includes(admin.user.id) && line.includes(technician.user.id),
      );

      expect(audit).toEqual([
        expect.stringMatching(
          /^warn \[UserAdministrationService\] Admin .* failed the administrator password check/,
        ),
        expect.stringMatching(
          /^warn \[UserAdministrationService\] Password of user .* changed by admin .*: previous tokens invalidated, 0 live remote session\(s\) closed by SYSTEM; realtime access revoked$/,
        ),
      ]);
    });

    it('en todo lo registrado y en todas las respuestas de este fichero: ni contrasenas, ni hashes, ni tokens, ni emails', async () => {
      // Los hashes que hay ahora en la tabla, ademas de los ya anotados.
      const rows = await users().find({ select: { password: true } });
      for (const { password } of rows) secrets.add(password);

      const logged = recorder.lines.join('\n');
      const answered = responses
        .map(
          (response) =>
            `${JSON.stringify(response.headers)}\n${response.text ?? ''}`,
        )
        .join('\n');

      // Control: hubo de todo.
      expect(responses.length).toBeGreaterThan(50);
      expect(logged).toContain('changed by admin');
      expect(logged).toContain('failed the administrator password check');
      expect(secrets.size).toBeGreaterThan(50);

      for (const secret of secrets) {
        expect(logged.includes(secret) ? secret : null).toBeNull();
        expect(answered.includes(secret) ? secret : null).toBeNull();
      }

      expect(logged).not.toMatch(/\$2[aby]\$/);
      expect(answered).not.toMatch(/\$2[aby]\$/);
      expect(logged).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/);
      expect(answered).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/);
    });
  });
});
