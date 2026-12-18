import { randomInt } from 'crypto';
import * as request from 'supertest';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { DeviceEnrollment } from '../src/devices/entities/device-enrollment.entity';
import { Device } from '../src/devices/entities/device.entity';
import { RemoteSessionEndedBy } from '../src/remote-sessions/enums/remote-session-ended-by.enum';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { parkTransactions } from './support/park-transaction';
import {
  EnrolledDevice,
  RevocationApp,
  startRevocationApp,
  Technician,
  waitFor,
} from './support/revocation-app';

/**
 * Administracion de dispositivos: quien puede hacerla y que pasa con los codigos
 * de activacion pendientes cuando el dispositivo se deshabilita.
 *
 * Todo por HTTP, con los modulos de produccion y PostgreSQL real (esquema
 * temporal). Las carreras son DETERMINISTAS: se detiene una transaccion real con
 * los locks que ya tomo (`parkTransactions`), se lanza la otra, se comprueba que
 * espera, y solo entonces se suelta la primera.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

interface IssuedCode {
  enrollmentCode: string;
  expiresAt: string;
}

describe('administracion de dispositivos (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  let technician: Technician;
  const restorers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    rc = await startRevocationApp();
    admin = await rc.seedTechnician([ValidRoles.admin]);
    technician = await rc.seedTechnician([ValidRoles.tecnico]);
  });

  afterEach(async () => {
    for (const restore of restorers.splice(0).reverse()) await restore();
    rc.closeClients();
  });

  afterAll(() => rc?.close());

  const as = (pending: request.Test, token: string) =>
    pending.set('Authorization', `Bearer ${token}`);

  const create = (token: string, body: object = { name: 'Tablet' }) =>
    as(request(rc.http).post('/devices'), token).send(body);

  const patch = (token: string, id: string, body: object) =>
    as(request(rc.http).patch(`/devices/${id}`), token).send(body);

  const generate = (token: string, id: string) =>
    as(request(rc.http).post(`/devices/${id}/enrollment`), token);

  /** Un dispositivo nuevo por la API, sin codigos ni credencial. */
  const newDevice = async (): Promise<Device> => {
    const response = await create(admin.token).expect(201);

    return response.body as Device;
  };

  const issue = async (id: string): Promise<string> => {
    const response = await generate(admin.token, id).expect(201);

    return (response.body as IssuedCode).enrollmentCode;
  };

  const setActive = (id: string, isActive: boolean) =>
    patch(admin.token, id, { isActive }).expect(200);

  /** Cada intento desde otra direccion: aqui no se prueba el limite. */
  const activate = (
    device: Pick<Device, 'publicId'>,
    code: string,
    info: object = {},
  ) =>
    request(rc.http)
      .post('/device-enrollment/activate')
      .set(
        'X-Forwarded-For',
        `198.19.${randomInt(0, 256)}.${randomInt(0, 256)}`,
      )
      .send({ publicId: device.publicId, code, ...info });

  const loginStatus = async (
    deviceId: string,
    deviceSecret: string,
  ): Promise<number> => {
    const { status } = await request(rc.http)
      .post('/device-auth/login')
      .set(
        'X-Forwarded-For',
        `198.19.${randomInt(0, 256)}.${randomInt(0, 256)}`,
      )
      .send({ deviceId, deviceSecret });

    return status;
  };

  /** Codigos del dispositivo, del mas antiguo al mas nuevo. */
  const enrollments = (deviceId: string): Promise<DeviceEnrollment[]> =>
    rc.dataSource.getRepository(DeviceEnrollment).find({
      where: { deviceId },
      order: { createdAt: 'ASC', expiresAt: 'ASC' },
    });

  /** Codigos que una activacion todavia podria consumir. */
  const pendingCount = async (deviceId: string): Promise<number> =>
    (await enrollments(deviceId)).filter(
      ({ usedAt, revokedAt, expiresAt }) =>
        !usedAt && !revokedAt && expiresAt > new Date(),
    ).length;

  /** Dispara ya la peticion: `supertest` no la envia hasta que se espera. */
  const fire = (pending: request.Test): Promise<request.Response> =>
    pending.then((response) => response);

  const park = async (
    table: Parameters<typeof parkTransactions>[1],
    column: string,
  ) => {
    const parked = await parkTransactions(rc, table, column);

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

  // ---------------------------------------------------------------------------

  describe('solo un admin administra', () => {
    let device: Device;

    beforeAll(async () => {
      device = await newDevice();
    });

    it('un admin crea, edita y enrola; tambien si ademas es tecnico', async () => {
      const both = await rc.seedTechnician([
        ValidRoles.tecnico,
        ValidRoles.admin,
      ]);

      for (const { token } of [admin, both]) {
        const created = await create(token, { name: 'Nueva' }).expect(201);
        const { id } = created.body as Device;

        await patch(token, id, { name: 'Editada' }).expect(200);
        await generate(token, id).expect(201);
        expect((await rc.deviceRow(id)).name).toBe('Editada');
      }
    });

    it.each([
      ['tecnico', [ValidRoles.tecnico]],
      ['sales', [ValidRoles.sales]],
      ['user', [ValidRoles.user]],
      ['tecnico + sales', [ValidRoles.tecnico, ValidRoles.sales]],
    ])('%s: 403 en las tres, y no pasa nada', async (_name, roles) => {
      const { token } = await rc.seedTechnician(roles);
      const code = await issue(device.id);
      const devices = rc.dataSource.getRepository(Device);
      const before = await devices.count();

      await create(token).expect(403);
      await patch(token, device.id, { name: 'Intrusa' }).expect(403);
      await patch(token, device.id, { isActive: false }).expect(403);
      await generate(token, device.id).expect(403);
      // Ni distingue un dispositivo que no existe, ni un cuerpo invalido.
      await generate(token, admin.user.id).expect(403);
      await patch(token, device.id, { publicId: '1' }).expect(403);

      expect(await devices.count()).toBe(before);
      expect(await rc.deviceRow(device.id)).toMatchObject({
        name: 'Tablet',
        isActive: true,
      });
      // El codigo del admin sigue siendo el vigente: un intento ajeno no lo
      // reemplazo.
      expect(await pendingCount(device.id)).toBe(1);
      await activate(device, code).expect(200);
    });

    it('sin token o con un Device JWT: 401', async () => {
      const tablet = await rc.enrollDevice();

      for (const token of [tablet.token, 'x']) {
        await create(token).expect(401);
        await patch(token, tablet.device.id, { name: 'x' }).expect(401);
        await generate(token, tablet.device.id).expect(401);
      }

      await request(rc.http).post('/devices').send({}).expect(401);
      expect(await enrollments(tablet.device.id)).toEqual([]);
    });

    it('un tecnico conserva el listado y la ficha', async () => {
      const list = await as(
        request(rc.http).get('/devices'),
        technician.token,
      ).expect(200);
      const one = await as(
        request(rc.http).get(`/devices/${device.id}`),
        technician.token,
      ).expect(200);

      expect((list.body as Device[]).map(({ id }) => id)).toContain(device.id);
      expect(one.body).toMatchObject({ id: device.id, isActive: true });
    });

    it('un tecnico conserva la asistencia entera, en un dispositivo que no administra', async () => {
      const tablet = await rc.enrollDevice();
      const socket = rc.connectDevice(tablet.token);
      const consoleSocket = rc.connectTechnician(technician.token);

      for (const { outcome } of [socket, consoleSocket])
        expect(await outcome).toEqual({ connected: true });
      await waitFor(
        () => socket.received('device:connected').length > 0,
        'device:connected',
      );

      const tabletApi = (pending: request.Test) => as(pending, tablet.token);
      const userApi = (pending: request.Test) => as(pending, technician.token);

      const created = await tabletApi(
        request(rc.http).post('/support-requests'),
      ).expect(201);
      const { id: requestId } = created.body as { id: string };

      await userApi(
        request(rc.http).get('/support-requests?status=WAITING'),
      ).expect(200);
      await userApi(
        request(rc.http).post(`/support-requests/${requestId}/assign`),
      ).expect((response) => expect([200, 201]).toContain(response.status));
      await tabletApi(
        request(rc.http).post(`/support-requests/${requestId}/accept`),
      ).expect((response) => expect([200, 201]).toContain(response.status));

      const sessionId = await rc.createSession(technician, requestId);

      for (const end of [socket, consoleSocket])
        expect(
          await end.emitWithAck('remote-session:join', {
            remoteSessionId: sessionId,
          }),
        ).toMatchObject({ joined: true });
      expect(
        await consoleSocket.emitWithAck('webrtc:offer', {
          remoteSessionId: sessionId,
          sdp: 'v=0',
        }),
      ).toMatchObject({ delivered: true });

      const session = `/remote-sessions/${sessionId}`;
      await userApi(request(rc.http).get('/remote-sessions/current')).expect(
        200,
      );
      await userApi(request(rc.http).get(`${session}/ice-config`)).expect(200);
      await userApi(request(rc.http).post(`${session}/activate`)).expect(200);
      await userApi(request(rc.http).post(`${session}/close`)).expect(200);

      const history = await userApi(
        request(rc.http).get(
          `/remote-sessions/history?deviceId=${tablet.device.id}`,
        ),
      ).expect(200);
      expect(history.body).toMatchObject({
        total: 1,
        items: [{ id: sessionId }],
      });
    });
  });

  // ---------------------------------------------------------------------------

  describe('un codigo emitido antes de deshabilitar no vuelve a servir', () => {
    it('deshabilitar y volver a habilitar: el anterior es 401, uno nuevo funciona', async () => {
      const device = await newDevice();
      const old = await issue(device.id);

      await setActive(device.id, false);
      await activate(device, old).expect(401);
      await setActive(device.id, true);
      await activate(device, old).expect(401);

      const fresh = await issue(device.id);
      const activated = await activate(device, fresh).expect(200);
      const { deviceSecret } = activated.body as { deviceSecret: string };

      expect(await loginStatus(device.id, deviceSecret)).toBe(200);
      await activate(device, old).expect(401);
    });

    it('queda anotado como invalidado, nunca como usado', async () => {
      const device = await newDevice();
      const before = new Date();
      await issue(device.id);

      await setActive(device.id, false);

      const [row] = await enrollments(device.id);
      expect(row.usedAt).toBeNull();
      expect(row.failedAttempts).toBe(0);
      expect(row.revokedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(row.revokedAt!.getTime()).toBeLessThanOrEqual(Date.now());

      // Ni reactivar ni repetir la desactivacion reescriben ese momento.
      await setActive(device.id, true);
      await setActive(device.id, false);
      expect((await enrollments(device.id))[0]).toEqual(row);
    });

    it('el historial no se toca: un codigo ya usado sigue siendo usado', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      await activate(device, code).expect(200);
      const [used] = await enrollments(device.id);

      await setActive(device.id, false);
      await setActive(device.id, true);

      expect(used.usedAt).not.toBeNull();
      expect(used.revokedAt).toBeNull();
      expect(await enrollments(device.id)).toEqual([used]);
      await activate(device, code).expect(401);
    });

    it('solo los de ese dispositivo', async () => {
      const [device, other] = [await newDevice(), await newDevice()];
      const otherCode = await issue(other.id);
      await issue(device.id);

      await setActive(device.id, false);

      await activate(other, otherCode).expect(200);
    });

    it('editar un dispositivo habilitado no invalida nada', async () => {
      const device = await newDevice();
      const code = await issue(device.id);

      await patch(admin.token, device.id, { name: 'Otra' }).expect(200);
      await setActive(device.id, true);

      await activate(device, code).expect(200);
    });

    it('deshabilitado por SQL con un codigo pendiente: habilitarlo lo invalida', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      await rc.dataSource
        .getRepository(Device)
        .update({ id: device.id }, { isActive: false });

      await setActive(device.id, true);

      await activate(device, code).expect(401);
      expect(await pendingCount(device.id)).toBe(0);
    });

    it('vencido: 401, con el dispositivo habilitado', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      await rc.dataSource
        .getRepository(DeviceEnrollment)
        .update(
          { deviceId: device.id },
          { expiresAt: new Date(Date.now() - 1_000) },
        );

      await activate(device, code).expect(401);

      const [row] = await enrollments(device.id);
      expect([row.usedAt, row.revokedAt]).toEqual([null, null]);
    });

    it('con el dispositivo deshabilitado no se generan: 400', async () => {
      const device = await newDevice();
      await setActive(device.id, false);

      await generate(admin.token, device.id).expect(400);
      expect(await enrollments(device.id)).toEqual([]);
      await generate(admin.token, admin.user.id).expect(404);
    });

    it('si la desactivacion no se confirma, el codigo sigue valiendo', async () => {
      const tablet = await rc.enrollDevice();
      const owner = await rc.seedTechnician();
      expect(await rc.connectDevice(tablet.token).outcome).toEqual({
        connected: true,
      });
      const code = await issue(tablet.device.id);
      const requestRow = await rc.seedAcceptedRequest(
        tablet.device.id,
        owner.user.id,
      );
      await rc.createSession(owner, requestRow.id);

      // Falla lo ULTIMO de la transaccion: completar la solicitud.
      const drop = `DROP TRIGGER IF EXISTS rc_fail ON "${rc.schema}"."support_requests";
        DROP FUNCTION IF EXISTS "${rc.schema}".rc_fail();`;
      restorers.push(() => rc.dataSource.query(drop));
      await rc.dataSource.query(`
        CREATE FUNCTION "${rc.schema}".rc_fail() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'fallo provocado'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER rc_fail BEFORE UPDATE ON "${rc.schema}"."support_requests"
          FOR EACH ROW EXECUTE FUNCTION "${rc.schema}".rc_fail();`);

      await patch(admin.token, tablet.device.id, { isActive: false }).expect(
        500,
      );
      await rc.dataSource.query(drop);

      expect((await rc.deviceRow(tablet.device.id)).isActive).toBe(true);
      expect(await pendingCount(tablet.device.id)).toBe(1);
      await activate(tablet.device, code).expect(200);
    });

    it('en la misma operacion que el cierre SYSTEM y el corte de la tablet', async () => {
      const tablet = await rc.enrollDevice();
      const socket = rc.connectDevice(tablet.token);
      expect(await socket.outcome).toEqual({ connected: true });
      const requestRow = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const sessionId = await rc.createSession(technician, requestRow.id);
      const code = await issue(tablet.device.id);

      await setActive(tablet.device.id, false);

      expect(await pendingCount(tablet.device.id)).toBe(0);
      expect(await rc.sessionRow(sessionId)).toMatchObject({
        status: RemoteSessionStatus.CLOSED,
        endedBy: RemoteSessionEndedBy.SYSTEM,
      });
      expect(await socket.disconnected).toBe('io server disconnect');

      await setActive(tablet.device.id, true);
      await activate(tablet.device, code).expect(401);
      expect((await rc.sessionRow(sessionId)).status).toBe(
        RemoteSessionStatus.CLOSED,
      );
    });
  });

  // ---------------------------------------------------------------------------

  describe('credenciales', () => {
    it('rehabilitar acepta la vigente y no resucita la que un re-enrolamiento revoco', async () => {
      const tablet: EnrolledDevice = await rc.enrollDevice();
      const current = await rc.reEnroll(admin, tablet.device);

      await setActive(tablet.device.id, false);
      expect(await loginStatus(tablet.device.id, current)).toBe(401);

      await setActive(tablet.device.id, true);
      expect(await loginStatus(tablet.device.id, current)).toBe(200);
      expect(await loginStatus(tablet.device.id, tablet.deviceSecret)).toBe(
        401,
      );
      expect(await rc.connectDevice(tablet.token).outcome).toMatchObject({
        connected: false,
      });
    });
  });

  // ---------------------------------------------------------------------------

  describe('carreras', () => {
    it('generar mientras se deshabilita: espera, responde 400 y no deja ningun codigo', async () => {
      const device = await newDevice();
      const parked = await park('devices', 'isActive');

      const disabling = fire(
        patch(admin.token, device.id, { isActive: false }),
      );
      await lockWaiters(1);
      // Lee el dispositivo todavia habilitado: la desactivacion no confirmo.
      const generating = fire(generate(admin.token, device.id));
      await lockWaiters(2);
      await parked.release();

      expect((await disabling).status).toBe(200);
      expect((await generating).status).toBe(400);
      expect(await enrollments(device.id)).toEqual([]);
    });

    it('deshabilitar mientras se genera: espera e invalida tambien el codigo nuevo', async () => {
      const device = await newDevice();
      const first = await issue(device.id);
      // La generacion se detiene al invalidar el codigo anterior, ya con el lock
      // del dispositivo.
      const parked = await park('device_enrollments', 'revokedAt');

      const generating = fire(generate(admin.token, device.id));
      await lockWaiters(1);
      const disabling = fire(
        patch(admin.token, device.id, { isActive: false }),
      );
      await lockWaiters(2);
      await parked.release();

      const generated = await generating;
      expect(generated.status).toBe(201);
      expect((await disabling).status).toBe(200);
      expect(await pendingCount(device.id)).toBe(0);

      await setActive(device.id, true);
      const second = (generated.body as IssuedCode).enrollmentCode;
      await activate(device, first).expect(401);
      await activate(device, second).expect(401);
      await activate(device, await issue(device.id)).expect(200);
    });

    it('activar mientras se deshabilita: 401, sin credencial y sin gastar el codigo como usado', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      const parked = await park('devices', 'isActive');

      const disabling = fire(
        patch(admin.token, device.id, { isActive: false }),
      );
      await lockWaiters(1);
      const activating = fire(activate(device, code));
      await lockWaiters(2);
      await parked.release();

      expect((await disabling).status).toBe(200);
      expect((await activating).status).toBe(401);

      const [row] = await enrollments(device.id);
      expect(row.usedAt).toBeNull();
      expect(row.revokedAt).not.toBeNull();

      await setActive(device.id, true);
      await activate(device, code).expect(401);
    });

    it('deshabilitar mientras se activa: la activacion vale, y el dispositivo queda fuera', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      const parked = await park('devices', 'manufacturer');

      const activating = fire(activate(device, code, { manufacturer: 'Acme' }));
      await lockWaiters(1);
      const disabling = fire(
        patch(admin.token, device.id, { isActive: false }),
      );
      await lockWaiters(2);
      await parked.release();

      const activated = await activating;
      expect(activated.status).toBe(200);
      expect((await disabling).status).toBe(200);

      const { deviceSecret } = activated.body as { deviceSecret: string };
      expect(await loginStatus(device.id, deviceSecret)).toBe(401);

      // El codigo se uso de verdad: consta como usado, no como invalidado.
      const [row] = await enrollments(device.id);
      expect(row.usedAt).not.toBeNull();
      expect(row.revokedAt).toBeNull();

      await setActive(device.id, true);
      expect(await loginStatus(device.id, deviceSecret)).toBe(200);
      await activate(device, code).expect(401);
    });

    it('activar mientras se rehabilita: un codigo que quedo de antes no entra', async () => {
      const device = await newDevice();
      const code = await issue(device.id);
      // Por SQL: la unica forma de llegar aqui con un codigo sin invalidar.
      await rc.dataSource
        .getRepository(Device)
        .update({ id: device.id }, { isActive: false });
      const parked = await park('devices', 'isActive');

      const enabling = fire(patch(admin.token, device.id, { isActive: true }));
      await lockWaiters(1);
      const activating = fire(activate(device, code));
      await lockWaiters(2);
      await parked.release();

      expect((await enabling).status).toBe(200);
      expect((await activating).status).toBe(401);
      expect((await enrollments(device.id))[0].usedAt).toBeNull();
    });

    it('dos generaciones a la vez dejan un solo codigo vigente', async () => {
      const device = await newDevice();

      // Cuatro: con seis, los intentos fallidos con los otros cinco ya
      // invalidarian el vigente.
      const codes = await Promise.all(
        Array.from({ length: 4 }, () => issue(device.id)),
      );

      expect(await pendingCount(device.id)).toBe(1);

      const accepted: number[] = [];
      for (const code of new Set(codes))
        accepted.push((await activate(device, code)).status);
      expect(accepted.filter((status) => status === 200)).toHaveLength(1);
    });

    it('rafaga de las cuatro operaciones: al deshabilitar no queda ningun codigo', async () => {
      const device = await newDevice();
      const codes: string[] = [];

      for (let round = 0; round < 6; round++) {
        codes.push(await issue(device.id));
        const responses = await Promise.all([
          fire(generate(admin.token, device.id)),
          fire(patch(admin.token, device.id, { isActive: false })),
          fire(activate(device, codes[codes.length - 1])),
          fire(patch(admin.token, device.id, { isActive: true })),
          fire(generate(admin.token, device.id)),
        ]);

        // Ninguna acaba en 500: ni interbloqueos ni estados imposibles.
        expect(
          responses.map(({ status }) => status).filter((s) => s >= 500),
        ).toEqual([]);
        for (const { body } of responses) {
          const { enrollmentCode } = body as Partial<IssuedCode>;
          if (enrollmentCode) codes.push(enrollmentCode);
        }

        await setActive(device.id, false);
        expect(await pendingCount(device.id)).toBe(0);
        await setActive(device.id, true);
      }

      for (const code of new Set(codes))
        await activate(device, code).expect(401);

      // Cada fila termino de una sola manera.
      for (const row of await enrollments(device.id))
        expect([row.usedAt, row.revokedAt].filter(Boolean)).toHaveLength(1);
    });
  });
});
