import { config as loadEnv } from 'dotenv';
import { randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { DEVICE_ALIAS_RATE_LIMITED } from '../src/devices/alias/device-alias.errors';
import { DEVICE_ALIAS_MAX_LENGTH } from '../src/devices/alias/device-alias.rules';
import { DEVICE_UPDATED_EVENT } from '../src/devices/device-updates.notifier';
import { Device } from '../src/devices/entities/device.entity';
import { DevicePresenceService } from '../src/devices/presence/device-presence.service';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { TechnicianRealtimeService } from '../src/signaling/realtime/technician-realtime.service';
import { parkTransactions } from './support/park-transaction';
import {
  EnrolledDevice,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  waitFor,
} from './support/revocation-app';

/**
 * Alias del dispositivo (`PUT /device/alias`, `alias` en `/devices`), busqueda,
 * `device:updated` y el `name` que recibe la tablet, contra PostgreSQL REAL y con
 * los modulos de produccion.
 *
 * Las carreras son deterministas: `parkTransactions` detiene la transaccion real
 * con sus locks tomados.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

interface DeviceBody {
  id: string;
  publicId: string;
  name: string | null;
  alias: string | null;
}

/** Lo que la app Android instalada exige de `name` (`requireString`). */
const readableByInstalledTablet = (body: unknown): boolean => {
  const { name } = body as { name?: unknown };
  return typeof name === 'string' && name.length > 0;
};

describe('Alias del dispositivo (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  let technician: Technician;

  const putAlias = (token: string | null, body?: object) => {
    const put = request(rc.http).put('/device/alias');
    if (token) void put.set('Authorization', `Bearer ${token}`);
    return (body ? put.send(body) : put).then((response) => response);
  };

  const patch = (id: string, body: object, by: Technician = admin) =>
    request(rc.http)
      .patch(`/devices/${id}`)
      .set('Authorization', `Bearer ${by.token}`)
      .send(body)
      .then((response) => response);

  const get = async <T>(path: string, token: string): Promise<T> => {
    const response = await request(rc.http)
      .get(path)
      .set('Authorization', `Bearer ${token}`);
    expect({ path, status: response.status }).toEqual({ path, status: 200 });
    return response.body as T;
  };

  const waiters = (count: number, description: string) =>
    waitFor(async () => (await rc.lockWaiters()) >= count, description);

  beforeAll(async () => {
    rc = await startRevocationApp();
    admin = await rc.seedTechnician([ValidRoles.admin]);
    technician = await rc.seedTechnician([ValidRoles.tecnico]);
  });

  afterEach(() => rc.closeClients());
  afterAll(async () => rc?.close());

  describe('desde la tablet', () => {
    it('alta, cambio y baja: normalizado, solo cambia alias y updatedAt, y vuelve en check-status y login', async () => {
      const { device, token, deviceSecret } = await rc.enrollDevice();
      const before = await rc.deviceRow(device.id);
      expect(before.alias).toBeNull();

      const created = await putAlias(token, {
        alias: '  Balanza Planta Norte ',
      });
      expect(created.status).toBe(200);
      expect(created.body).toEqual({ alias: 'Balanza Planta Norte' });

      const after = await rc.deviceRow(device.id);
      expect(after.updatedAt.getTime()).toBeGreaterThan(
        before.updatedAt.getTime(),
      );
      expect(after).toEqual({
        ...before,
        alias: 'Balanza Planta Norte',
        updatedAt: after.updatedAt,
      });

      expect(
        await get<DeviceBody>('/device-auth/check-status', token),
      ).toMatchObject({
        id: device.id,
        publicId: device.publicId,
        name: device.name,
        alias: 'Balanza Planta Norte',
      });

      expect((await putAlias(token, { alias: 'Báscula Sur' })).body).toEqual({
        alias: 'Báscula Sur',
      });
      const login = await request(rc.http)
        .post('/device-auth/login')
        .send({ deviceId: device.id, deviceSecret });
      expect(login.body).toMatchObject({ alias: 'Báscula Sur' });

      for (const empty of [null, '', '   ']) {
        await putAlias(token, { alias: 'Algo' });
        const removed = await putAlias(token, { alias: empty });
        expect(removed.status).toBe(200);
        expect(removed.body).toEqual({ alias: null });
        expect((await rc.deviceRow(device.id)).alias).toBeNull();
      }
    });

    it('datos invalidos o campos ajenos: 400 y nada cambia', async () => {
      const { device, token } = await rc.enrollDevice();
      await putAlias(token, { alias: 'Original' });
      const before = await rc.deviceRow(device.id);
      const other = await rc.enrollDevice();

      const invalid: Array<object | undefined> = [
        undefined,
        {},
        { alias: 7 },
        { alias: ['a'] },
        { alias: 'a'.repeat(DEVICE_ALIAS_MAX_LENGTH + 1) },
        { alias: 'dos\nlineas' },
        { alias: 'nulo\0' },
        { alias: 'x', name: 'Otro cliente' },
        { alias: 'x', roles: ['admin'] },
        { alias: 'x', isActive: false },
        { alias: 'x', publicId: '111-111-111' },
        { alias: 'x', deviceId: other.device.id },
        { alias: 'x', id: other.device.id },
      ];

      for (const body of invalid)
        expect({ body, status: (await putAlias(token, body)).status }).toEqual({
          body,
          status: 400,
        });

      expect(await rc.deviceRow(device.id)).toEqual(before);
      expect((await rc.deviceRow(other.device.id)).alias).toBeNull();
    });

    it('aislamiento: cada tablet solo cambia el suyo; dos pueden tener el mismo', async () => {
      const a = await rc.enrollDevice();
      const b = await rc.enrollDevice();

      await putAlias(a.token, { alias: 'Tolva' });
      expect((await rc.deviceRow(b.device.id)).alias).toBeNull();

      expect((await putAlias(b.token, { alias: 'Tolva' })).status).toBe(200);
      await putAlias(b.token, { alias: null });
      expect((await rc.deviceRow(a.device.id)).alias).toBe('Tolva');
    });

    it('solo un Device JWT vigente: sin token, usuario, deshabilitado o credencial vieja, 401', async () => {
      const { device, token } = await rc.enrollDevice();
      await putAlias(token, { alias: 'Queda' });

      for (const wrong of [null, 'x.y.z', technician.token, admin.token])
        expect((await putAlias(wrong, { alias: 'No' })).status).toBe(401);

      await patch(device.id, { isActive: false });
      expect((await putAlias(token, { alias: 'No' })).status).toBe(401);
      await patch(device.id, { isActive: true });

      const secret = await rc.reEnroll(admin, device);
      expect((await putAlias(token, { alias: 'No' })).status).toBe(401);
      expect((await rc.deviceRow(device.id)).alias).toBe('Queda');

      const renewed = await rc.loginDevice(device.id, secret);
      expect((await putAlias(renewed, { alias: 'Nuevo' })).status).toBe(200);
    });

    it('limite: el 11o cambio seguido da 429 con codigo y no escribe; otra tablet sigue', async () => {
      const { device, token } = await rc.enrollDevice();

      for (let n = 1; n <= 10; n++)
        expect((await putAlias(token, { alias: `A${n}` })).status).toBe(200);

      const limited = await putAlias(token, { alias: 'A11' });
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({
        code: DEVICE_ALIAS_RATE_LIMITED,
        retryAfterSeconds: expect.any(Number) as number,
      });
      expect((await rc.deviceRow(device.id)).alias).toBe('A10');

      const other = await rc.enrollDevice();
      expect((await putAlias(other.token, { alias: 'B' })).status).toBe(200);
    });
  });

  describe('conservacion', () => {
    it('sobrevive a desconectarse, a deshabilitar y a re-enrolar; la activacion lo devuelve', async () => {
      const { device, token } = await rc.enrollDevice();
      await putAlias(token, { alias: 'Persistente' });

      const tablet = rc.connectDevice(token);
      expect(await tablet.outcome).toEqual({ connected: true });
      tablet.client.close();
      await waitFor(
        () => !rc.app.get(DevicePresenceService).isOnline(device.id),
        'desconexion',
      );

      await patch(device.id, { isActive: false });
      await patch(device.id, { isActive: true });

      const code = await request(rc.http)
        .post(`/devices/${device.id}/enrollment`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(201);
      const activation = await request(rc.http)
        .post('/device-enrollment/activate')
        .send({
          publicId: device.publicId,
          code: (code.body as { enrollmentCode: string }).enrollmentCode,
          appVersion: '9.9.9',
        });

      expect(activation.status).toBe(200);
      expect(activation.body).toMatchObject({
        publicId: device.publicId,
        name: device.name,
        alias: 'Persistente',
      });
      expect((await rc.deviceRow(device.id)).alias).toBe('Persistente');
    });

    it('eliminado: 404 en la consola, 401 en la tablet, la fila y el historial conservan el alias', async () => {
      const { device, token } = await rc.enrollDevice();
      await putAlias(token, { alias: 'Eliminada' });
      expect(await rc.connectDevice(token).outcome).toEqual({
        connected: true,
      });
      const accepted = await rc.seedAcceptedRequest(
        device.id,
        technician.user.id,
      );
      const sessionId = await rc.createSession(technician, accepted.id);
      await request(rc.http)
        .post(`/remote-sessions/${sessionId}/close`)
        .set('Authorization', `Bearer ${technician.token}`)
        .expect(200);

      await request(rc.http)
        .delete(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(204);

      expect((await patch(device.id, { alias: 'No' })).status).toBe(404);
      expect((await putAlias(token, { alias: 'No' })).status).toBe(401);
      expect((await rc.deviceRow(device.id)).alias).toBe('Eliminada');
      expect(
        await get<DeviceBody[]>('/devices?search=Eliminada', admin.token),
      ).toEqual([]);

      const history = await get<{ items: Array<{ device: DeviceBody }> }>(
        `/remote-sessions/history?deviceId=${device.id}`,
        technician.token,
      );
      expect(history.items.map((item) => item.device)).toEqual([
        {
          id: device.id,
          publicId: device.publicId,
          name: device.name,
          alias: 'Eliminada',
        },
      ]);
    });
  });

  describe('administracion y lecturas', () => {
    it('admin crea y edita; tecnico solo lee; sin alias en el PATCH no se toca, y name tampoco', async () => {
      const response = await request(rc.http)
        .post('/devices')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ name: 'Akron - Norte - Balanza 1', alias: ' Norte ' });
      expect(response.status).toBe(201);
      const created = response.body as DeviceBody;
      expect(created.alias).toBe('Norte');

      const renamed = await patch(created.id, { alias: 'Sur' });
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({
        publicId: created.publicId,
        name: 'Akron - Norte - Balanza 1',
        alias: 'Sur',
      });

      expect((await patch(created.id, { model: 'T10A' })).body).toMatchObject({
        alias: 'Sur',
        model: 'T10A',
      });

      for (const role of [
        ValidRoles.tecnico,
        ValidRoles.sales,
        ValidRoles.user,
      ])
        expect(
          (
            await patch(
              created.id,
              { alias: 'No' },
              await rc.seedTechnician([role]),
            )
          ).status,
        ).toBe(403);

      for (const alias of [5, 'a\nb', 'a'.repeat(DEVICE_ALIAS_MAX_LENGTH + 1)])
        expect((await patch(created.id, { alias })).status).toBe(400);
      expect((await patch(created.id, { publicId: '1' })).status).toBe(400);

      expect(
        await get<DeviceBody>(`/devices/${created.id}`, technician.token),
      ).toMatchObject({ alias: 'Sur' });

      expect((await patch(created.id, { alias: ' ' })).body).toMatchObject({
        alias: null,
        name: 'Akron - Norte - Balanza 1',
      });
      await patch(created.id, { alias: 'Otra vez' });
      expect((await patch(created.id, { alias: null })).body).toMatchObject({
        alias: null,
      });
    });

    it('lista, ficha, solicitudes, sesion viva e historial: name, alias y publicId, siempre los ACTUALES', async () => {
      const { device, token } = await rc.enrollDevice();
      const mine = await rc.seedTechnician([ValidRoles.tecnico]);
      await putAlias(token, { alias: 'Primero' });
      expect(await rc.connectDevice(token).outcome).toEqual({
        connected: true,
      });
      const accepted = await rc.seedAcceptedRequest(device.id, mine.user.id);
      const sessionId = await rc.createSession(mine, accepted.id);

      const seen = async () => ({
        list: (await get<DeviceBody[]>('/devices', mine.token)).find(
          ({ id }) => id === device.id,
        ),
        one: await get<DeviceBody>(`/devices/${device.id}`, mine.token),
        request: (
          await get<Array<{ id: string; device: DeviceBody }>>(
            '/support-requests',
            mine.token,
          )
        ).find(({ id }) => id === accepted.id)?.device,
        session: (
          await get<{ remoteSession: { device: DeviceBody } }>(
            '/remote-sessions/current',
            mine.token,
          )
        ).remoteSession.device,
      });
      const expected = (alias: string) => ({
        id: device.id,
        publicId: device.publicId,
        name: device.name,
        alias,
      });

      for (const body of Object.values(await seen()))
        expect(body).toMatchObject(expected('Primero'));

      await putAlias(token, { alias: 'Segundo' });
      for (const body of Object.values(await seen()))
        expect(body).toMatchObject(expected('Segundo'));

      await request(rc.http)
        .post(`/remote-sessions/${sessionId}/close`)
        .set('Authorization', `Bearer ${mine.token}`)
        .expect(200);
      await putAlias(token, { alias: 'Tercero' });

      // No es una fotografia: la asistencia se hizo con "Primero" y "Segundo".
      const history = await get<{ items: Array<{ device: DeviceBody }> }>(
        `/remote-sessions/history?deviceId=${device.id}`,
        mine.token,
      );
      expect(history.items[0].device).toEqual(expected('Tercero'));
    });

    it('busqueda por nombre, alias e identificador, sin acentos ni mayusculas, con comodines literales', async () => {
      const mark = `Z${randomInt(100_000, 999_999)}Q`;
      const rows = rc.dataSource.getRepository(Device);
      const named = await rows.save(
        rows.create({ publicId: '901-777-123', name: `${mark} Akrón Ñandú` }),
      );
      const aliased = await rows.save(
        rows.create({
          publicId: '902-778-124',
          name: null,
          alias: `${mark} Báscula 100%_A`,
        }),
      );
      const ids = async (search: string) =>
        (
          await get<DeviceBody[]>(
            `/devices?search=${encodeURIComponent(search)}`,
            technician.token,
          )
        ).map(({ id }) => id);

      // Los mas nuevos primero, como la lista entera.
      expect(await ids(mark)).toEqual([aliased.id, named.id]);
      expect(await ids(`${mark.toLowerCase()} akron nandu`)).toEqual([
        named.id,
      ]);
      expect(await ids(` ${mark} BASCULA `)).toEqual([aliased.id]);
      expect(await ids('100%_A')).toEqual([aliased.id]);
      expect(await ids(`${mark}%100`)).toEqual([]);
      expect(await ids('901-777-123')).toEqual([named.id]);
      expect(await ids('901777123')).toEqual([named.id]);
      expect(await ids('902 778 124')).toEqual([aliased.id]);
      expect(await ids(`'; DROP TABLE devices; --`)).toEqual([]);

      const status = async (query: string, token = technician.token) =>
        (
          await request(rc.http)
            .get(`/devices${query}`)
            .set('Authorization', `Bearer ${token}`)
        ).status;

      expect(await status('?search=')).toBe(400);
      expect(await status(`?search=${'a'.repeat(101)}`)).toBe(400);
      expect(await status('?search=a%00b')).toBe(400);
      expect(await status('?search=a&search=b')).toBe(400);
      // Un parametro desconocido se sigue ignorando, como antes.
      expect(await status('?otro=1')).toBe(200);
      const { token } = await rc.seedTechnician([ValidRoles.sales]);
      expect(await status('?search=a', token)).toBe(403);
    });
  });

  describe('device:updated y asistencia activa', () => {
    it('llega a tecnicos y admins, nunca a otros roles ni a tablets, solo con el id y solo si algo cambio', async () => {
      const { device, token } = await rc.enrollDevice();
      const other = await rc.enrollDevice();
      const outsider = await rc.seedTechnician([
        ValidRoles.sales,
        ValidRoles.user,
      ]);

      const adminSocket = rc.connectTechnician(admin.token);
      const technicianSocket = rc.connectTechnician(technician.token);
      const outsiderSocket = rc.connectTechnician(outsider.token);
      const deviceAsTechnician = rc.connectTechnician(token);
      const tablet = rc.connectDevice(token);
      const otherTablet = rc.connectDevice(other.token);

      expect(await adminSocket.outcome).toEqual({ connected: true });
      expect(await technicianSocket.outcome).toEqual({ connected: true });
      expect(await tablet.outcome).toEqual({ connected: true });
      expect(await otherTablet.outcome).toEqual({ connected: true });
      expect((await outsiderSocket.outcome).connected).toBe(false);
      expect((await deviceAsTechnician.outcome).connected).toBe(false);

      const received = () =>
        [adminSocket, technicianSocket].map((socket) =>
          socket.received(DEVICE_UPDATED_EVENT),
        );
      const payload = { deviceId: device.id };

      await putAlias(token, { alias: 'Uno' });
      await waitFor(
        () => received().every((events) => events.length === 1),
        'aviso de la tablet',
      );
      await patch(device.id, { alias: 'Dos' });
      await waitFor(
        () => received().every((events) => events.length === 2),
        'aviso del admin',
      );
      await patch(device.id, { name: 'Nombre nuevo' });
      await waitFor(
        () => received().every((events) => events.length === 3),
        'aviso del nombre',
      );

      // Sin cambio efectivo, rechazado o invalido: silencio.
      await putAlias(token, { alias: ' Dos ' });
      await patch(device.id, { alias: 'Dos', name: 'Nombre nuevo' });
      await patch(device.id, {});
      await patch(device.id, { alias: 'x' }, technician);
      await putAlias(token, { alias: 'a\nb' });
      await settle(300);

      expect(received()).toEqual([
        [payload, payload, payload],
        [payload, payload, payload],
      ]);
      for (const socket of [
        outsiderSocket,
        deviceAsTechnician,
        tablet,
        otherTablet,
      ])
        expect(socket.received(DEVICE_UPDATED_EVENT)).toEqual([]);
    });

    it.each([RemoteSessionStatus.CONNECTING, RemoteSessionStatus.ACTIVE])(
      'editar durante una asistencia %s no la toca: misma fila, mismos sockets, signaling vivo',
      async (status) => {
        const { device, token } = await rc.enrollDevice();
        const mine = await rc.seedTechnician([ValidRoles.tecnico]);
        const tablet = rc.connectDevice(token);
        const console_ = rc.connectTechnician(mine.token);
        expect(await tablet.outcome).toEqual({ connected: true });
        expect(await console_.outcome).toEqual({ connected: true });

        const accepted = await rc.seedAcceptedRequest(device.id, mine.user.id);
        const remoteSessionId = await rc.createSession(mine, accepted.id);
        for (const side of [tablet, console_])
          expect(
            await side.emitWithAck('remote-session:join', { remoteSessionId }),
          ).toMatchObject({ joined: true });
        if (status === RemoteSessionStatus.ACTIVE)
          await request(rc.http)
            .post(`/remote-sessions/${remoteSessionId}/activate`)
            .set('Authorization', `Bearer ${mine.token}`)
            .expect(200);
        await settle(200);

        const session = await rc.sessionRow(remoteSessionId);
        const supportRequest = await rc.requestRow(accepted.id);
        expect(session.status).toBe(status);
        const others = (socket: typeof tablet) =>
          [...socket.events]
            .filter(([event]) => event !== DEVICE_UPDATED_EVENT)
            .map(([event, list]) => `${event}:${list.length}`);
        const before = [others(tablet), others(console_)];

        expect((await putAlias(token, { alias: 'En vivo' })).status).toBe(200);
        expect(
          (await patch(device.id, { alias: 'En vivo 2', name: 'Otro' })).status,
        ).toBe(200);
        await waitFor(
          () => console_.received(DEVICE_UPDATED_EVENT).length === 2,
          'avisos',
        );
        await settle(200);

        expect(await rc.sessionRow(remoteSessionId)).toEqual(session);
        expect(await rc.requestRow(accepted.id)).toEqual(supportRequest);
        expect([others(tablet), others(console_)]).toEqual(before);
        expect(tablet.client.connected && console_.client.connected).toBe(true);
        expect(rc.app.get(DevicePresenceService).isOnline(device.id)).toBe(
          true,
        );

        // El relay sigue autorizado sin volver a unirse.
        expect(
          await console_.emitWithAck('webrtc:ice-candidate', {
            remoteSessionId,
            candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
          }),
        ).toMatchObject({ delivered: true });
        await waitFor(
          () => tablet.received('webrtc:ice-candidate').length === 1,
          'relay tras editar',
        );
      },
    );

    it('si el aviso falla, el cambio queda guardado y la respuesta es 200', async () => {
      const { device, token } = await rc.enrollDevice();
      const spy = jest
        .spyOn(
          rc.app.get(TechnicianRealtimeService, { strict: false }),
          'emitToAllTechnicians',
        )
        .mockImplementation(() => {
          throw new Error('transport down');
        });
      rc.app.useLogger(false);

      try {
        expect((await putAlias(token, { alias: 'Firme' })).status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        rc.app.useLogger(['error']);
      }
      expect((await rc.deviceRow(device.id)).alias).toBe('Firme');
    });
  });

  describe('concurrencia: gana el ultimo cambio confirmado', () => {
    /** `first` queda detenido con la fila bloqueada; `second` llega y espera. */
    const race = async (
      column: 'alias' | 'isActive',
      first: () => Promise<request.Response>,
      second: () => Promise<request.Response>,
    ) => {
      const parked = await parkTransactions(rc, 'devices', column);

      try {
        const one = first();
        await waiters(1, 'la primera, detenida');
        const two = second();
        await waiters(2, 'la segunda, esperando la fila');
        await parked.release();
        return [(await one).status, (await two).status];
      } finally {
        await parked.release();
        await parked.drop();
      }
    };

    let tablet: EnrolledDevice;
    beforeEach(async () => (tablet = await rc.enrollDevice()));

    it('admin primero, tablet despues: queda el de la tablet y el resto de la edicion del admin', async () => {
      expect(
        await race(
          'alias',
          () => patch(tablet.device.id, { alias: 'Admin', name: 'Akron' }),
          () => putAlias(tablet.token, { alias: 'Tablet' }),
        ),
      ).toEqual([200, 200]);
      expect(await rc.deviceRow(tablet.device.id)).toMatchObject({
        alias: 'Tablet',
        name: 'Akron',
      });
    });

    it('tablet primero, admin despues: queda el del admin', async () => {
      expect(
        await race(
          'alias',
          () => putAlias(tablet.token, { alias: 'Tablet' }),
          () => patch(tablet.device.id, { alias: 'Admin' }),
        ),
      ).toEqual([200, 200]);
      expect((await rc.deviceRow(tablet.device.id)).alias).toBe('Admin');
    });

    it('un PATCH que no trae alias no pisa el que la tablet acaba de confirmar', async () => {
      expect(
        await race(
          'alias',
          () => putAlias(tablet.token, { alias: 'Tablet' }),
          () => patch(tablet.device.id, { name: 'Akron' }),
        ),
      ).toEqual([200, 200]);
      expect(await rc.deviceRow(tablet.device.id)).toMatchObject({
        alias: 'Tablet',
        name: 'Akron',
      });
    });

    it('desactivacion en curso: la tablet espera, 401 y nada guardado', async () => {
      expect(
        await race(
          'isActive',
          () => patch(tablet.device.id, { isActive: false }),
          () => putAlias(tablet.token, { alias: 'Tarde' }),
        ),
      ).toEqual([200, 401]);
      expect((await rc.deviceRow(tablet.device.id)).alias).toBeNull();
    });
  });

  describe('name para la tablet cuando el administrativo es null', () => {
    it('activacion, login y check-status llevan el publicId; la consola sigue viendo null y nada se guarda', async () => {
      const created = (
        await request(rc.http)
          .post('/devices')
          .set('Authorization', `Bearer ${admin.token}`)
          .send({})
          .expect(201)
      ).body as DeviceBody;
      expect(created.name).toBeNull();

      const code = await request(rc.http)
        .post(`/devices/${created.id}/enrollment`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(201);
      const activation = await request(rc.http)
        .post('/device-enrollment/activate')
        .send({
          publicId: created.publicId,
          code: (code.body as { enrollmentCode: string }).enrollmentCode,
        })
        .expect(200);
      const login = await request(rc.http)
        .post('/device-auth/login')
        .send({
          deviceId: created.id,
          deviceSecret: (activation.body as { deviceSecret: string })
            .deviceSecret,
        })
        .expect(200);
      const { token } = login.body as { token: string };
      const status = () => get<DeviceBody>('/device-auth/check-status', token);

      for (const body of [activation.body, login.body, await status()]) {
        expect(body).toMatchObject({ name: created.publicId, alias: null });
        expect(readableByInstalledTablet(body)).toBe(true);
      }
      expect((await rc.deviceRow(created.id)).name).toBeNull();
      expect(
        await get<DeviceBody>(`/devices/${created.id}`, admin.token),
      ).toMatchObject({ name: null });

      await patch(created.id, { name: 'Akron' });
      expect((await status()).name).toBe('Akron');
      await patch(created.id, { name: null });
      expect((await status()).name).toBe(created.publicId);
    });
  });

  it('POST y PATCH /devices sin cuerpo: como {}, nunca 500', async () => {
    const created = await request(rc.http)
      .post('/devices')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: null, alias: null });

    const { id } = created.body as DeviceBody;
    await patch(id, { alias: 'Queda' });
    const updated = await request(rc.http)
      .patch(`/devices/${id}`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ alias: 'Queda' });
  });

  it('PATCH de un id que no existe: 404', async () => {
    expect((await patch(randomUUID(), { alias: 'x' })).status).toBe(404);
  });
});
