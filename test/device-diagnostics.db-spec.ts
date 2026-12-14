import { config as loadEnv } from 'dotenv';
import { randomInt } from 'crypto';
import * as request from 'supertest';
import { QueryRunner } from 'typeorm';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { DEVICE_DIAGNOSTICS_RATE_LIMITED } from '../src/devices/diagnostics/device-diagnostics-rate-limiter';
import { DeviceDiagnosticsService } from '../src/devices/diagnostics/device-diagnostics.service';
import { Device } from '../src/devices/entities/device.entity';
import { DevicePresenceService } from '../src/devices/presence/device-presence.service';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { SupportRequestStatus } from '../src/support-requests/enums/support-request-status.enum';
import {
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  waitFor,
} from './support/revocation-app';

/**
 * Diagnostico basico de dispositivos (`POST /device/diagnostics`) contra
 * PostgreSQL REAL, con los modulos de produccion y la autenticacion real de
 * los dos tipos de identidad.
 *
 * Las carreras con la revocacion se reproducen de forma DETERMINISTA: un
 * trigger detiene la transaccion REAL de desactivacion o de re-enrolamiento a
 * mitad de camino (con la fila del dispositivo ya bloqueada) hasta que la
 * prueba suelta un advisory lock. Asi se prueba el orden exacto de los locks,
 * no una coincidencia de tiempos.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

interface Diagnostics {
  appVersion: string | null;
  appBuildNumber: string | null;
  batteryLevel: number | null;
  isCharging: boolean | null;
  reportedAt: string;
}

interface PublishBody {
  applied: boolean;
  diagnostics: Diagnostics;
}

interface DeviceBody {
  id: string;
  isOnline: boolean;
  isActive: boolean;
  appVersion: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  diagnostics: Diagnostics | null;
  updatedAt: string;
}

interface Enrolled {
  device: Device;
  secret: string;
  token: string;
}

const DIAGNOSTICS_UPDATE = /^UPDATE\s+\S*"devices"\s+SET\s+"diagnostics/;
const LOCKING_DEVICE_READ = /FROM\s+\S*"devices".*FOR NO KEY UPDATE/s;

const FULL = {
  appVersion: '1.4.0',
  appBuildNumber: '42',
  batteryLevel: 78,
  isCharging: true,
};

describe('Diagnostico de dispositivos (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];

  const onQuery = (query: string, parameters: unknown[] = []) =>
    queries.push({ query, parameters });

  const diagnosticWrites = (deviceId: string) =>
    queries.filter(
      ({ query, parameters }) =>
        DIAGNOSTICS_UPDATE.test(query) && parameters.includes(deviceId),
    ).length;

  /**
   * Flujo REAL completo: alta por un admin, codigo de enrolamiento, activacion
   * desde la tablet y login del dispositivo.
   */
  const enrollForReal = async (
    app: RevocationApp = rc,
    by: Technician = admin,
  ): Promise<Enrolled> => {
    const created = await request(app.http)
      .post('/devices')
      .set('Authorization', `Bearer ${by.token}`)
      .send({ name: `Tablet ${randomInt(0, 1_000_000)}`, appVersion: '1.0.0' })
      .expect(201);

    const device = created.body as Device;
    const secret = await app.reEnroll(by, device);

    return {
      device,
      secret,
      token: await app.loginDevice(device.id, secret),
    };
  };

  /** Envia la peticion YA (supertest es perezoso hasta el primer `then`). */
  const publish = (
    token: string,
    body: object = FULL,
    app: RevocationApp = rc,
  ) =>
    request(app.http)
      .post('/device/diagnostics')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .then((response) => response);

  const getDevice = async (
    deviceId: string,
    app: RevocationApp = rc,
    by: Technician = admin,
  ): Promise<DeviceBody> =>
    (
      await request(app.http)
        .get(`/devices/${deviceId}`)
        .set('Authorization', `Bearer ${by.token}`)
        .expect(200)
    ).body as DeviceBody;

  const row = (deviceId: string) => rc.deviceRow(deviceId);

  /**
   * Detiene en un trigger `BEFORE UPDATE OF <column> ON <table>` toda
   * transaccion que llegue alli, hasta `release()`. La transaccion detenida
   * conserva los locks que ya tomo (la fila del dispositivo, en las tres que
   * se usan aqui).
   */
  const park = async (
    table: 'devices' | 'device_credentials',
    column: string,
  ) => {
    const key = randomInt(1, 2 ** 31 - 1);
    const name = `park_${table}_${randomInt(0, 1_000_000)}`;
    const fn = `"${rc.schema}"."${name}"`;

    const holder: QueryRunner = rc.dataSource.createQueryRunner();
    await holder.connect();
    await holder.query('SELECT pg_advisory_lock($1)', [key]);

    await rc.dataSource.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${key});
        RETURN NEW;
      END $$`);
    await rc.dataSource.query(`
      CREATE TRIGGER "${name}"
        BEFORE UPDATE OF "${column}" ON "${rc.schema}"."${table}"
        FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

    let released = false;

    return {
      release: async () => {
        if (released) return;
        released = true;
        await holder.query('SELECT pg_advisory_unlock($1)', [key]);
        await holder.release();
      },
      drop: async () => {
        await rc.dataSource.query(
          `DROP TRIGGER IF EXISTS "${name}" ON "${rc.schema}"."${table}"`,
        );
        await rc.dataSource.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      },
    };
  };

  const waitForLockWaiters = (count: number, description: string) =>
    waitFor(async () => (await rc.lockWaiters()) >= count, description);

  beforeAll(async () => {
    rc = await startRevocationApp({ onQuery });
    admin = await rc.seedTechnician([ValidRoles.admin]);
  });

  afterEach(() => {
    rc.closeClients();
    queries.length = 0;
  });

  afterAll(async () => {
    await rc?.close();
  });

  describe('persistencia', () => {
    it('dispositivo sin diagnostico: columnas null y diagnostics null', async () => {
      const { device } = await enrollForReal();

      expect(await row(device.id)).toEqual(
        expect.objectContaining({
          diagnosticsAppVersion: null,
          diagnosticsAppBuildNumber: null,
          diagnosticsBatteryLevel: null,
          diagnosticsIsCharging: null,
          diagnosticsReportedAt: null,
        }),
      );
      expect((await getDevice(device.id)).diagnostics).toBeNull();
    });

    it('A. primera publicacion: un UPDATE con lock, hora del servidor y updatedAt intacto', async () => {
      const { device, token } = await enrollForReal();
      const before = await row(device.id);
      const sentAt = Date.now();
      queries.length = 0;

      const response = await publish(token);

      expect(response.status).toBe(200);
      const body = response.body as PublishBody;
      expect(body.applied).toBe(true);
      expect(body.diagnostics).toEqual({
        ...FULL,
        reportedAt: expect.any(String) as string,
      });

      const reportedAt = new Date(body.diagnostics.reportedAt).getTime();
      expect(reportedAt).toBeGreaterThanOrEqual(sentAt);
      expect(reportedAt).toBeLessThanOrEqual(Date.now());

      // Lo guardado es exactamente lo respondido (sin desfase de zona horaria:
      // la suite corre fuera de UTC a proposito).
      const after = await row(device.id);
      expect(after.diagnosticsReportedAt!.toISOString()).toBe(
        body.diagnostics.reportedAt,
      );
      expect(after).toEqual({
        ...before,
        diagnosticsAppVersion: '1.4.0',
        diagnosticsAppBuildNumber: '42',
        diagnosticsBatteryLevel: 78,
        diagnosticsIsCharging: true,
        diagnosticsReportedAt: after.diagnosticsReportedAt,
      });
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(after.appVersion).toBe('1.0.0');

      expect(diagnosticWrites(device.id)).toBe(1);
      expect(queries.some(({ query }) => LOCKING_DEVICE_READ.test(query))).toBe(
        true,
      );

      expect((await getDevice(device.id)).diagnostics).toEqual(
        body.diagnostics,
      );
    });

    it('B y C. actualizacion de bateria y parcial: se conserva la version y avanza reportedAt', async () => {
      const { device, token } = await enrollForReal();

      const first = (await publish(token)).body as PublishBody;
      await settle(5);
      const battery = await publish(token, { batteryLevel: 61 });
      await settle(5);
      const charging = await publish(token, {
        isCharging: false,
        appVersion: null,
      });

      expect(battery.status).toBe(200);
      expect(charging.status).toBe(200);

      const stored = await getDevice(device.id);
      expect(stored.diagnostics).toEqual({
        appVersion: '1.4.0',
        appBuildNumber: '42',
        batteryLevel: 61,
        isCharging: false,
        reportedAt: (charging.body as PublishBody).diagnostics.reportedAt,
      });
      expect(
        new Date(stored.diagnostics!.reportedAt).getTime(),
      ).toBeGreaterThan(new Date(first.diagnostics.reportedAt).getTime());
    });

    it('publicacion repetida identica: segura, un UPDATE cada una y reportedAt avanza', async () => {
      const { device, token } = await enrollForReal();

      const first = (await publish(token)).body as PublishBody;
      await settle(5);
      const second = (await publish(token)).body as PublishBody;

      expect(second.applied).toBe(true);
      expect({ ...second.diagnostics, reportedAt: null }).toEqual({
        ...first.diagnostics,
        reportedAt: null,
      });
      expect(new Date(second.diagnostics.reportedAt).getTime()).toBeGreaterThan(
        new Date(first.diagnostics.reportedAt).getTime(),
      );
      expect(diagnosticWrites(device.id)).toBe(2);
    });

    it('integridad: escribe solo en la fila del dispositivo del token', async () => {
      const a = await enrollForReal();
      const b = await enrollForReal();

      await publish(a.token, { batteryLevel: 12 });

      expect((await row(a.device.id)).diagnosticsBatteryLevel).toBe(12);
      expect((await row(b.device.id)).diagnosticsReportedAt).toBeNull();
      expect((await getDevice(b.device.id)).diagnostics).toBeNull();
    });

    it('el rango de bateria lo garantiza tambien PostgreSQL (CHECK)', async () => {
      const { device } = await enrollForReal();

      for (const level of [-1, 101])
        await expect(
          rc.dataSource.query(
            `UPDATE "${rc.schema}"."devices" SET "diagnosticsBatteryLevel" = $1 WHERE id = $2`,
            [level, device.id],
          ),
        ).rejects.toMatchObject({
          driverError: expect.objectContaining({
            code: '23514',
            constraint: 'CHK_devices_diagnostics_battery_level',
          }) as unknown,
        });
    });

    it('validacion: 400 sin escribir nada', async () => {
      const { device, token } = await enrollForReal();
      queries.length = 0;

      for (const body of [
        { batteryLevel: 101 },
        { batteryLevel: 7.5 },
        { isCharging: 'true' },
        { appBuildNumber: '9'.repeat(33) },
        { deviceId: device.id, batteryLevel: 5 },
        {},
      ])
        expect((await publish(token, body)).status).toBe(400);

      expect(diagnosticWrites(device.id)).toBe(0);
      expect((await row(device.id)).diagnosticsReportedAt).toBeNull();
    });
  });

  describe('autenticacion y autorizacion', () => {
    it('sin token o con el JWT de un tecnico: 401', async () => {
      const technician = await rc.seedTechnician([ValidRoles.tecnico]);

      const anonymous = await request(rc.http)
        .post('/device/diagnostics')
        .send(FULL);
      expect(anonymous.status).toBe(401);

      expect((await publish(technician.token)).status).toBe(401);
      expect((await publish(admin.token)).status).toBe(401);
    });

    it('un Device JWT no lee la API administrativa, y un tecnico si', async () => {
      const { device, token } = await enrollForReal();
      const technician = await rc.seedTechnician([ValidRoles.tecnico]);
      const sales = await rc.seedTechnician([ValidRoles.sales]);

      await request(rc.http)
        .get(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(401);
      await request(rc.http)
        .get('/devices')
        .set('Authorization', `Bearer ${sales.token}`)
        .expect(403);

      await publish(token, { batteryLevel: 33 });
      expect(
        (await getDevice(device.id, rc, technician)).diagnostics?.batteryLevel,
      ).toBe(33);
    });

    it('E. dispositivo desactivado: 401 y el ultimo diagnostico se conserva', async () => {
      const { device, token } = await enrollForReal();
      const published = (await publish(token)).body as PublishBody;

      await request(rc.http)
        .patch(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ isActive: false })
        .expect(200);

      queries.length = 0;
      expect((await publish(token, { batteryLevel: 1 })).status).toBe(401);
      expect(diagnosticWrites(device.id)).toBe(0);

      const shown = await getDevice(device.id);
      expect(shown.isActive).toBe(false);
      expect(shown.diagnostics).toEqual(published.diagnostics);
    });

    it('F. re-enrolamiento: la credencial anterior da 401, la nueva publica y el diagnostico no se pierde', async () => {
      const { device, token: oldToken } = await enrollForReal();
      await publish(oldToken, { appVersion: '1.3.0', batteryLevel: 50 });

      const newSecret = await rc.reEnroll(admin, device);
      const newToken = await rc.loginDevice(device.id, newSecret);

      expect((await publish(oldToken, { batteryLevel: 1 })).status).toBe(401);
      expect((await row(device.id)).diagnosticsBatteryLevel).toBe(50);

      const fresh = await publish(newToken, { batteryLevel: 49 });
      expect(fresh.status).toBe(200);
      expect((fresh.body as PublishBody).diagnostics).toEqual(
        expect.objectContaining({ appVersion: '1.3.0', batteryLevel: 49 }),
      );
    });
  });

  describe('revocacion concurrente (transacciones reales detenidas a mitad)', () => {
    it('desactivacion EN CURSO cuando llega la publicacion: espera su commit y responde 401', async () => {
      const { device, token } = await enrollForReal();
      const parked = await park('devices', 'isActive');

      try {
        // La desactivacion real bloquea la fila y queda detenida al escribir.
        const deactivation = request(rc.http)
          .patch(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ isActive: false })
          .then((r) => r);
        await waitForLockWaiters(1, 'desactivacion detenida');

        // El guard lee lo confirmado (aun activo) y deja pasar; la escritura
        // espera el lock de la fila.
        const publication = publish(token);
        await waitForLockWaiters(2, 'publicacion esperando la fila');

        await parked.release();

        expect((await deactivation).status).toBe(200);
        const response = await publication;
        expect(response.status).toBe(401);
        expect(response.body).not.toHaveProperty('code');
      } finally {
        await parked.release();
        await parked.drop();
      }

      expect(await row(device.id)).toEqual(
        expect.objectContaining({
          isActive: false,
          diagnosticsReportedAt: null,
        }),
      );
    });

    it('re-enrolamiento EN CURSO (solo bloquea la fila, no la modifica): espera su commit y la credencial vieja da 401', async () => {
      const { device, token: oldToken } = await enrollForReal();

      const code = await request(rc.http)
        .post(`/devices/${device.id}/enrollment`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(201);

      // Se detiene al revocar la credencial anterior, con la fila de `devices`
      // ya bloqueada y SIN modificarla (la activacion no trae datos tecnicos).
      const parked = await park('device_credentials', 'revokedAt');

      try {
        const activation = request(rc.http)
          .post('/device-enrollment/activate')
          .send({
            publicId: device.publicId,
            code: (code.body as { enrollmentCode: string }).enrollmentCode,
          })
          .then((r) => r);
        await waitForLockWaiters(1, 'activacion detenida');

        const publication = publish(oldToken);
        await waitForLockWaiters(2, 'publicacion esperando la fila');

        await parked.release();

        expect((await activation).status).toBe(200);
        expect((await publication).status).toBe(401);
      } finally {
        await parked.release();
        await parked.drop();
      }

      expect((await row(device.id)).diagnosticsReportedAt).toBeNull();
    });

    it.each([
      [
        'desactivacion',
        async (device: Device) =>
          request(rc.http)
            .patch(`/devices/${device.id}`)
            .set('Authorization', `Bearer ${admin.token}`)
            .send({ isActive: false }),
      ],
      [
        're-enrolamiento',
        async (device: Device) => {
          const code = await request(rc.http)
            .post(`/devices/${device.id}/enrollment`)
            .set('Authorization', `Bearer ${admin.token}`)
            .expect(201);
          return request(rc.http)
            .post('/device-enrollment/activate')
            .send({
              publicId: device.publicId,
              code: (code.body as { enrollmentCode: string }).enrollmentCode,
            });
        },
      ],
    ])(
      'publicacion EN CURSO cuando llega la %s: se guarda antes, la revocacion espera y despues todo da 401',
      async (_title, revoke) => {
        const { device, token } = await enrollForReal();
        const parked = await park('devices', 'diagnosticsReportedAt');
        let revocation: Promise<request.Response> | null = null;

        try {
          // La publicacion ya tiene la fila bloqueada y queda detenida al
          // escribir.
          const publication = publish(token, { batteryLevel: 64 });
          await waitForLockWaiters(1, 'publicacion detenida');

          revocation = revoke(device).then((r) => r);
          await waitForLockWaiters(2, 'revocacion esperando la fila');

          await parked.release();

          const published = await publication;
          expect(published.status).toBe(200);
          expect((published.body as PublishBody).applied).toBe(true);
          expect((await revocation).status).toBe(200);
        } finally {
          await parked.release();
          await parked.drop();
        }

        // Se guardo ANTES de que la revocacion se completara...
        expect((await row(device.id)).diagnosticsBatteryLevel).toBe(64);

        // ...y una vez completada, el mismo token ya no escribe nada.
        queries.length = 0;
        expect((await publish(token, { batteryLevel: 1 })).status).toBe(401);
        expect(diagnosticWrites(device.id)).toBe(0);
        expect((await row(device.id)).diagnosticsBatteryLevel).toBe(64);
      },
    );
  });

  describe('G. concurrencia', () => {
    it('publicaciones simultaneas del mismo dispositivo: todas 200, sin deadlocks, gana la ultima recibida', async () => {
      const { device, token } = await enrollForReal();

      const responses = await Promise.all(
        [10, 20, 30, 40, 50, 60, 70, 80].map((batteryLevel) =>
          publish(token, { batteryLevel }),
        ),
      );

      expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));

      const bodies = responses.map((r) => r.body as PublishBody);
      const applied = bodies.filter((b) => b.applied);
      expect(applied.length).toBeGreaterThanOrEqual(1);

      const latest = applied.reduce((a, b) =>
        new Date(a.diagnostics.reportedAt) >= new Date(b.diagnostics.reportedAt)
          ? a
          : b,
      );

      const stored = await row(device.id);
      expect(stored.diagnosticsReportedAt!.toISOString()).toBe(
        latest.diagnostics.reportedAt,
      );
      expect(stored.diagnosticsBatteryLevel).toBe(
        latest.diagnostics.batteryLevel,
      );

      // Una descartada lo dice y devuelve lo que habia guardado EN ESE
      // MOMENTO: el diagnostico de otra publicacion de la tanda que se aplico
      // (y que despues pudo pisar otra aun mas reciente).
      const appliedAt = applied.map((b) => b.diagnostics.reportedAt);
      for (const body of bodies.filter((b) => !b.applied))
        expect(appliedAt).toContain(body.diagnostics.reportedAt);
    });

    it.each([
      ['la reciente toma el lock primero', [2_000, 1_000]],
      ['la antigua toma el lock primero', [1_000, 2_000]],
    ])(
      'orden con un lock real (%s): gana la recibida despues y la antigua no escribe',
      async (_title, offsets) => {
        const { device } = await enrollForReal();
        const [{ id: credentialId }] = await rc.dataSource.query<
          Array<{ id: string }>
        >(
          `SELECT id FROM "${rc.schema}"."device_credentials" WHERE "deviceId" = $1 AND "revokedAt" IS NULL`,
          [device.id],
        );
        const service = rc.app.get(DeviceDiagnosticsService);
        const base = Date.now();

        const holder = rc.dataSource.createQueryRunner();
        await holder.connect();
        await holder.startTransaction();
        await holder.query(
          `SELECT id FROM "${rc.schema}"."devices" WHERE id = $1 FOR UPDATE`,
          [device.id],
        );

        const pending: Array<Promise<{ applied: boolean }>> = [];

        for (const [index, offset] of offsets.entries()) {
          pending.push(
            service.publish(
              { deviceId: device.id, credentialId },
              { batteryLevel: offset / 100, appVersion: `v${offset}` },
              new Date(base + offset),
            ),
          );
          await waitForLockWaiters(index + 1, `publicacion ${index} en cola`);
        }

        await holder.commitTransaction();
        await holder.release();

        const results = await Promise.all(pending);
        const stored = await row(device.id);

        expect(stored.diagnosticsReportedAt).toEqual(new Date(base + 2_000));
        expect(stored.diagnosticsBatteryLevel).toBe(20);
        expect(stored.diagnosticsAppVersion).toBe('v2000');

        const olderIndex = offsets.indexOf(1_000);
        // Si la antigua llego primero, se aplico y despues la piso la reciente;
        // si llego despues, se descarto entera.
        expect(results[olderIndex].applied).toBe(olderIndex === 0);
        expect(results[offsets.indexOf(2_000)].applied).toBe(true);
      },
    );
  });

  it('D y J. con la tablet conectada y en sesion: ni presencia, ni sesion, ni solicitud, ni eventos cambian', async () => {
    const { device, token } = await enrollForReal();
    const technician = await rc.seedTechnician([ValidRoles.tecnico]);

    const tablet = rc.connectDevice(token);
    expect(await tablet.outcome).toEqual({ connected: true });
    const consoleSocket = rc.connectTechnician(technician.token);
    expect(await consoleSocket.outcome).toEqual({ connected: true });

    await waitFor(
      async () => (await row(device.id)).lastConnectedAt !== null,
      'conexion persistida',
    );

    const supportRequest = await rc.seedAcceptedRequest(
      device.id,
      technician.user.id,
    );
    const sessionId = await rc.createSession(technician, supportRequest.id);
    await settle(200);

    const sessionBefore = await rc.sessionRow(sessionId);
    const requestBefore = await rc.requestRow(supportRequest.id);
    const deviceBefore = await row(device.id);
    const eventsBefore = {
      tablet: [...tablet.events.keys()].map((k) => tablet.received(k).length),
      console: [...consoleSocket.events.keys()].map(
        (k) => consoleSocket.received(k).length,
      ),
    };

    const response = await publish(token, { batteryLevel: 15 });
    expect(response.status).toBe(200);
    await settle(300);

    expect(await rc.sessionRow(sessionId)).toEqual(sessionBefore);
    expect(sessionBefore.status).toBe(RemoteSessionStatus.CONNECTING);
    expect(await rc.requestRow(supportRequest.id)).toEqual(requestBefore);
    expect(requestBefore.status).toBe(SupportRequestStatus.ACCEPTED);

    const deviceAfter = await row(device.id);
    expect(deviceAfter.lastConnectedAt).toEqual(deviceBefore.lastConnectedAt);
    expect(deviceAfter.lastDisconnectedAt).toEqual(
      deviceBefore.lastDisconnectedAt,
    );
    expect(deviceAfter.updatedAt).toEqual(deviceBefore.updatedAt);
    expect(rc.app.get(DevicePresenceService).isOnline(device.id)).toBe(true);

    // Ningun evento nuevo en ninguno de los dos extremos.
    expect({
      tablet: [...tablet.events.keys()].map((k) => tablet.received(k).length),
      console: [...consoleSocket.events.keys()].map(
        (k) => consoleSocket.received(k).length,
      ),
    }).toEqual(eventsBefore);
    expect(tablet.client.connected).toBe(true);

    // D. Desconectada, el diagnostico sigue ahi y la presencia es OFFLINE.
    tablet.client.close();
    await waitFor(
      async () => (await row(device.id)).lastDisconnectedAt !== null,
      'desconexion persistida',
    );

    const offline = await getDevice(device.id);
    expect(offline.isOnline).toBe(false);
    expect(offline.diagnostics?.batteryLevel).toBe(15);
  });

  it('limite: la 11a publicacion seguida da 429 con codigo y no escribe', async () => {
    const { device, token } = await enrollForReal();

    for (let i = 0; i < 10; i++)
      expect((await publish(token, { batteryLevel: i })).status).toBe(200);

    queries.length = 0;
    const limited = await publish(token, { batteryLevel: 99 });

    expect(limited.status).toBe(429);
    expect(limited.body).toEqual(
      expect.objectContaining({
        statusCode: 429,
        code: DEVICE_DIAGNOSTICS_RATE_LIMITED,
        retryAfterSeconds: expect.any(Number) as number,
      }),
    );
    expect(diagnosticWrites(device.id)).toBe(0);
    expect((await row(device.id)).diagnosticsBatteryLevel).toBe(9);

    // Otro dispositivo no se ve afectado.
    const other = await enrollForReal();
    expect((await publish(other.token, { batteryLevel: 1 })).status).toBe(200);
  });

  it('fallo real de PostgreSQL al escribir: 500 sin el mensaje del driver y lo anterior intacto', async () => {
    const { device, token } = await enrollForReal();
    const published = (await publish(token, { batteryLevel: 70 }))
      .body as PublishBody;
    const fn = `"${rc.schema}".reject_diagnostics_write`;

    await rc.dataSource.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'escritura de diagnostico rechazada por la prueba';
      END $$`);
    await rc.dataSource.query(`
      CREATE TRIGGER reject_diagnostics_write
        BEFORE UPDATE OF "diagnosticsReportedAt" ON "${rc.schema}"."devices"
        FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

    try {
      const failed = await publish(token, { batteryLevel: 10 });

      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed.body)).not.toContain('rechazada');
      expect(failed.body).not.toHaveProperty('applied');
    } finally {
      await rc.dataSource.query(
        `DROP TRIGGER reject_diagnostics_write ON "${rc.schema}"."devices"`,
      );
      await rc.dataSource.query(`DROP FUNCTION ${fn}()`);
    }

    expect((await getDevice(device.id)).diagnostics).toEqual(
      published.diagnostics,
    );

    // Y la siguiente publicacion funciona.
    expect((await publish(token, { batteryLevel: 11 })).status).toBe(200);
  });

  it('GET /devices: diagnostics en la lista, igual que en GET /devices/:id, con una sola lectura', async () => {
    const reported = await enrollForReal();
    const silent = await enrollForReal();
    await publish(reported.token, FULL);
    queries.length = 0;

    const list = (
      await request(rc.http)
        .get('/devices')
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(200)
    ).body as DeviceBody[];

    expect(
      queries.filter(
        ({ query }) =>
          /^SELECT/.test(query) && query.includes(`"${rc.schema}"."devices"`),
      ),
    ).toHaveLength(1);

    const listed = list.find((d) => d.id === reported.device.id)!;
    expect(listed).toEqual(await getDevice(reported.device.id));
    expect(listed.diagnostics).toEqual(
      expect.objectContaining({
        ...FULL,
        reportedAt: expect.any(String) as string,
      }),
    );
    expect(list.find((d) => d.id === silent.device.id)!.diagnostics).toBeNull();
    expect(JSON.stringify(list)).not.toMatch(/secretHash|deviceSecret/);
  });
});

/**
 * DDL que cambia el esquema. `CREATE EXTENSION IF NOT EXISTS "uuid-ossp"` no
 * cuenta: TypeORM lo envia en CADA arranque (tambien sin este cambio) porque
 * hay columnas `uuid` generadas.
 */
const isSchemaChange = (query: string): boolean =>
  /^\s*(ALTER|CREATE|DROP)\b/i.test(query) &&
  !/^\s*CREATE EXTENSION IF NOT EXISTS/i.test(query);

/** Reinicios del backend contra la MISMA base. */
describe('Diagnostico de dispositivos tras reiniciar el backend', () => {
  it('H. el diagnostico persiste y el mismo Device JWT sigue publicando', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;

    try {
      const admin = await first.seedTechnician([ValidRoles.admin]);
      const { device, token } = await first.enrollDevice();

      const published = (
        await request(first.http)
          .post('/device/diagnostics')
          .set('Authorization', `Bearer ${token}`)
          .send(FULL)
          .expect(200)
      ).body as PublishBody;

      await first.app.close();
      first.closeClients();

      second = await startRevocationApp({ schema: first.schema });

      const shown = (
        await request(second.http)
          .get(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .expect(200)
      ).body as DeviceBody;

      expect(shown.isOnline).toBe(false);
      expect(shown.diagnostics).toEqual(published.diagnostics);

      const after = await request(second.http)
        .post('/device/diagnostics')
        .set('Authorization', `Bearer ${token}`)
        .send({ batteryLevel: 5 })
        .expect(200);
      expect((after.body as PublishBody).diagnostics).toEqual(
        expect.objectContaining({ appVersion: '1.4.0', batteryLevel: 5 }),
      );
    } finally {
      if (second) await second.close();
    }
  });

  it('I. compatibilidad con datos anteriores: synchronize solo AGREGA columnas y el CHECK, y las filas viejas quedan sin diagnostico', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;
    const schema = first.schema;

    try {
      const admin = await first.seedTechnician([ValidRoles.admin]);
      const { device, token } = await first.enrollDevice();
      const before = await first.deviceRow(device.id);

      // El esquema tal como estaba antes de este cambio.
      await first.dataSource.query(`
        ALTER TABLE "${schema}"."devices"
          DROP CONSTRAINT "CHK_devices_diagnostics_battery_level",
          DROP COLUMN "diagnosticsAppVersion",
          DROP COLUMN "diagnosticsAppBuildNumber",
          DROP COLUMN "diagnosticsBatteryLevel",
          DROP COLUMN "diagnosticsIsCharging",
          DROP COLUMN "diagnosticsReportedAt"`);

      await first.app.close();
      first.closeClients();

      const ddl: string[] = [];
      second = await startRevocationApp({
        schema,
        onQuery: (query) => {
          if (isSchemaChange(query)) ddl.push(query.trim());
        },
      });

      expect(ddl).toHaveLength(6);
      for (const statement of ddl)
        expect(statement).toMatch(
          new RegExp(`^ALTER TABLE "${schema}"\\."devices" ADD `),
        );
      expect(ddl.join('\n')).toMatch(/ADD "diagnosticsAppVersion" text/);
      expect(ddl.join('\n')).toMatch(/ADD "diagnosticsAppBuildNumber" text/);
      expect(ddl.join('\n')).toMatch(/ADD "diagnosticsBatteryLevel" smallint/);
      expect(ddl.join('\n')).toMatch(/ADD "diagnosticsIsCharging" boolean/);
      expect(ddl.join('\n')).toMatch(/ADD "diagnosticsReportedAt" TIMESTAMP/);
      expect(ddl.join('\n')).toMatch(
        /ADD CONSTRAINT "CHK_devices_diagnostics_battery_level" CHECK/,
      );

      const restarted = second;
      const after = await restarted.deviceRow(device.id);
      expect(after).toEqual({
        ...before,
        diagnosticsAppVersion: null,
        diagnosticsAppBuildNumber: null,
        diagnosticsBatteryLevel: null,
        diagnosticsIsCharging: null,
        diagnosticsReportedAt: null,
      });

      const shown = (
        await request(restarted.http)
          .get(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .expect(200)
      ).body as DeviceBody;
      expect(shown.diagnostics).toBeNull();

      await request(restarted.http)
        .post('/device/diagnostics')
        .set('Authorization', `Bearer ${token}`)
        .send({ batteryLevel: 42 })
        .expect(200);

      // Un tercer arranque no vuelve a tocar el esquema.
      await restarted.app.close();
      restarted.closeClients();
      const ddlAgain: string[] = [];
      second = await startRevocationApp({
        schema,
        onQuery: (query) => {
          if (isSchemaChange(query)) ddlAgain.push(query.trim());
        },
      });
      expect(ddlAgain).toEqual([]);
    } finally {
      if (second) await second.close();
    }
  });
});
