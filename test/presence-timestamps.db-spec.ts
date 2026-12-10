import { config as loadEnv } from 'dotenv';
import * as request from 'supertest';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { Device } from '../src/devices/entities/device.entity';
import {
  DevicePresenceTimestampColumn,
  DevicePresenceTimestampsService,
  PRESENCE_TIMESTAMP_RETRY_DELAYS_MS,
} from '../src/devices/presence/device-presence-timestamps.service';
import { DevicePresenceService } from '../src/devices/presence/device-presence.service';
import {
  EnrolledDevice,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
  waitFor,
} from './support/revocation-app';

/**
 * `lastConnectedAt` / `lastDisconnectedAt` contra PostgreSQL real y clientes
 * Socket.IO reales.
 *
 * Mismo banco que `revocation.db-spec.ts`: modulos de produccion, esquema
 * temporal propio y `socket.io-client` de verdad. Cada `UPDATE` de presencia
 * que envia la aplicacion se cuenta desde el logger de TypeORM, con sus
 * parametros: asi se mide cuantas escrituras cuesta cada conexion y cada
 * desconexion.
 *
 * Las carreras entre escrituras se reproducen de forma DETERMINISTA con un lock
 * real sobre la fila del dispositivo; el fallo de PostgreSQL, con un trigger
 * que rechaza la escritura de verdad.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

interface PresenceWrite {
  column: DevicePresenceTimestampColumn;
  parameters: unknown[];
}

interface DeviceBody {
  id: string;
  isActive: boolean;
  isOnline: boolean;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  updatedAt: string;
}

const PRESENCE_UPDATE =
  /^UPDATE\s+\S*"devices"\s+SET\s+"(lastConnectedAt|lastDisconnectedAt)"/;

describe('Fechas de presencia persistentes (PostgreSQL + Socket.IO reales)', () => {
  let rc: RevocationApp;
  let admin: Technician;

  /** UPDATE de presencia enviados por la aplicacion, en orden. */
  const presenceWrites: PresenceWrite[] = [];
  /** Todas las sentencias, para contar lecturas. */
  const queries: string[] = [];

  const onQuery = (query: string, parameters: unknown[] = []) => {
    queries.push(query);

    const match = PRESENCE_UPDATE.exec(query);

    if (match)
      presenceWrites.push({
        column: match[1] as DevicePresenceTimestampColumn,
        parameters,
      });
  };

  const writes = (deviceId: string, column: DevicePresenceTimestampColumn) =>
    presenceWrites.filter(
      (write) => write.column === column && write.parameters.includes(deviceId),
    ).length;

  const row = (deviceId: string): Promise<Device> => rc.deviceRow(deviceId);

  const waitForRow = async (
    deviceId: string,
    condition: (device: Device) => boolean,
    description: string,
  ): Promise<Device> => {
    let last!: Device;

    await waitFor(
      async () => condition((last = await row(deviceId))),
      description,
    );

    return last;
  };

  const getDevice = async (
    deviceId: string,
    app: RevocationApp = rc,
  ): Promise<DeviceBody> =>
    (
      await request(app.http)
        .get(`/devices/${deviceId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(200)
    ).body as DeviceBody;

  const connected = async (socket: TestSocket): Promise<TestSocket> => {
    expect(await socket.outcome).toEqual({ connected: true });
    return socket;
  };

  const isOnline = (deviceId: string, app: RevocationApp = rc) =>
    app.app.get(DevicePresenceService).isOnline(deviceId);

  beforeAll(async () => {
    rc = await startRevocationApp({ onQuery });
    admin = await rc.seedTechnician([ValidRoles.admin]);
  });

  afterEach(async () => {
    rc.closeClients();
    // Las desconexiones de esta prueba escriben ahora: que no se cuenten en la
    // siguiente.
    await settle(300);
    presenceWrites.length = 0;
    queries.length = 0;
  });

  afterAll(async () => {
    await rc?.close();
  });

  it('dispositivo historico: null en PostgreSQL y en la API', async () => {
    const { device } = await rc.enrollDevice();

    expect(await row(device.id)).toEqual(
      expect.objectContaining({
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      }),
    );
    expect(await getDevice(device.id)).toEqual(
      expect.objectContaining({
        isOnline: false,
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      }),
    );
  });

  it('conexion aceptada: un UPDATE, la hora del backend y updatedAt intacto', async () => {
    const { device, token } = await rc.enrollDevice();
    const { updatedAt } = await row(device.id);

    const before = Date.now();
    await connected(rc.connectDevice(token));
    const after = Date.now();

    const persisted = await waitForRow(
      device.id,
      (current) => current.lastConnectedAt !== null,
      'lastConnectedAt persistido',
    );

    // El instante es el del registro en la presencia (en hora del proceso,
    // que en test:db NO es UTC): ida y vuelta exacta por `timestamp`.
    expect(persisted.lastConnectedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(persisted.lastConnectedAt!.getTime()).toBeLessThanOrEqual(after);
    expect(persisted.lastDisconnectedAt).toBeNull();
    // La presencia no es una edicion del dispositivo.
    expect(persisted.updatedAt).toEqual(updatedAt);

    const body = await getDevice(device.id);

    expect(body.isOnline).toBe(true);
    expect(body.lastConnectedAt).toBe(persisted.lastConnectedAt!.toISOString());
    expect(body.lastDisconnectedAt).toBeNull();

    expect(writes(device.id, 'lastConnectedAt')).toBe(1);
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(0);
  });

  it('cierre del ultimo socket: un UPDATE de lastDisconnectedAt, posterior a la conexion', async () => {
    const { device, token } = await rc.enrollDevice();
    const socket = await connected(rc.connectDevice(token));
    await waitForRow(device.id, (d) => d.lastConnectedAt !== null, 'conexion');

    socket.client.close();

    const persisted = await waitForRow(
      device.id,
      (current) => current.lastDisconnectedAt !== null,
      'lastDisconnectedAt persistido',
    );

    expect(isOnline(device.id)).toBe(false);
    expect(persisted.lastDisconnectedAt!.getTime()).toBeGreaterThanOrEqual(
      persisted.lastConnectedAt!.getTime(),
    );
    expect(await getDevice(device.id)).toEqual(
      expect.objectContaining({
        isOnline: false,
        lastConnectedAt: persisted.lastConnectedAt!.toISOString(),
        lastDisconnectedAt: persisted.lastDisconnectedAt!.toISOString(),
      }),
    );

    expect(writes(device.id, 'lastConnectedAt')).toBe(1);
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(1);
  });

  it('reconexiones consecutivas: fechas siempre crecientes, dos UPDATE por ciclo', async () => {
    const { device, token } = await rc.enrollDevice();
    const seen: Array<{ connected: number; disconnected: number }> = [];

    for (let cycle = 0; cycle < 3; cycle++) {
      const previous = seen[cycle - 1];
      const socket = await connected(rc.connectDevice(token));

      const afterConnect = await waitForRow(
        device.id,
        (d) =>
          d.lastConnectedAt !== null &&
          (!previous || d.lastConnectedAt.getTime() > previous.connected),
        `conexion ${cycle}`,
      );

      socket.client.close();

      const afterDisconnect = await waitForRow(
        device.id,
        (d) =>
          d.lastDisconnectedAt !== null &&
          (!previous || d.lastDisconnectedAt.getTime() > previous.disconnected),
        `desconexion ${cycle}`,
      );

      expect(afterDisconnect.lastConnectedAt).toEqual(
        afterConnect.lastConnectedAt,
      );

      seen.push({
        connected: afterDisconnect.lastConnectedAt!.getTime(),
        disconnected: afterDisconnect.lastDisconnectedAt!.getTime(),
      });
    }

    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].connected).toBeGreaterThanOrEqual(
        seen[i - 1].disconnected,
      );
      expect(seen[i].disconnected).toBeGreaterThan(seen[i - 1].disconnected);
    }

    expect(writes(device.id, 'lastConnectedAt')).toBe(3);
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(3);
  });

  it('dos sockets simultaneos: cerrar uno no escribe la desconexion; cerrar el ultimo, si', async () => {
    const { device, token } = await rc.enrollDevice();

    const first = await connected(rc.connectDevice(token));
    const second = await connected(rc.connectDevice(token));
    await waitFor(
      () => writes(device.id, 'lastConnectedAt') === 2,
      'dos conexiones',
    );

    first.client.close();
    await first.disconnected;
    await settle(300);

    expect(isOnline(device.id)).toBe(true);
    expect((await row(device.id)).lastDisconnectedAt).toBeNull();
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(0);

    second.client.close();

    await waitForRow(
      device.id,
      (d) => d.lastDisconnectedAt !== null,
      'desconexion del ultimo socket',
    );
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(1);
  });

  it('revocacion administrativa: lastDisconnectedAt al cerrar sus sockets y ninguna conexion posterior', async () => {
    const { device, token } = await rc.enrollDevice();
    const socket = await connected(rc.connectDevice(token));
    const { lastConnectedAt } = await waitForRow(
      device.id,
      (d) => d.lastConnectedAt !== null,
      'conexion',
    );

    const response = await request(rc.http)
      .patch(`/devices/${device.id}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ isActive: false })
      .expect(200);

    await socket.disconnected;

    const persisted = await waitForRow(
      device.id,
      (d) => d.lastDisconnectedAt !== null,
      'desconexion por revocacion',
    );

    expect((response.body as DeviceBody).isOnline).toBe(false);
    expect(persisted.lastDisconnectedAt!.getTime()).toBeGreaterThanOrEqual(
      lastConnectedAt!.getTime(),
    );

    // Un dispositivo desactivado no conecta y no escribe.
    expect(await rc.connectDevice(token).outcome).toEqual(
      expect.objectContaining({ connected: false }),
    );
    await settle(300);

    expect((await row(device.id)).lastConnectedAt).toEqual(lastConnectedAt);
    expect(writes(device.id, 'lastConnectedAt')).toBe(1);
    expect(writes(device.id, 'lastDisconnectedAt')).toBe(1);
  });

  it('re-enrolamiento: cierre de la credencial vieja y conexion posterior con la nueva', async () => {
    const enrolled: EnrolledDevice = await rc.enrollDevice();
    const { device } = enrolled;
    const old = await connected(rc.connectDevice(enrolled.token));
    await waitForRow(device.id, (d) => d.lastConnectedAt !== null, 'conexion');

    const secret = await rc.reEnroll(admin, device);
    await old.disconnected;

    const revoked = await waitForRow(
      device.id,
      (d) => d.lastDisconnectedAt !== null,
      'desconexion por re-enrolamiento',
    );

    // El token de la credencial revocada no conecta ni escribe.
    expect(await rc.connectDevice(enrolled.token).outcome).toEqual(
      expect.objectContaining({ connected: false }),
    );
    await settle(300);
    expect(writes(device.id, 'lastConnectedAt')).toBe(1);

    const token = await rc.loginDevice(device.id, secret);
    await connected(rc.connectDevice(token));

    const reconnected = await waitForRow(
      device.id,
      (d) => d.lastConnectedAt!.getTime() > revoked.lastConnectedAt!.getTime(),
      'conexion con la credencial nueva',
    );

    expect(reconnected.lastConnectedAt!.getTime()).toBeGreaterThanOrEqual(
      revoked.lastDisconnectedAt!.getTime(),
    );
    expect(reconnected.lastDisconnectedAt).toEqual(revoked.lastDisconnectedAt);
    expect((await getDevice(device.id)).isOnline).toBe(true);
  });

  it('conexiones rechazadas (token invalido o vacio) no escriben nada', async () => {
    const { device } = await rc.enrollDevice();

    expect(await rc.connectDevice('no-es-un-jwt').outcome).toEqual(
      expect.objectContaining({ connected: false }),
    );
    expect(await rc.connectDevice('').outcome).toEqual(
      expect.objectContaining({ connected: false }),
    );
    await settle(300);

    expect(presenceWrites).toEqual([]);
    expect(await row(device.id)).toEqual(
      expect.objectContaining({
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      }),
    );
  });

  describe('escrituras concurrentes sobre la misma fila (lock real)', () => {
    /**
     * Instancia propia del servicio: sin la memoria de la instancia de la app,
     * la escritura vieja llega de verdad a PostgreSQL y es el `UPDATE`
     * condicionado el que tiene que descartarla.
     */
    const freshWriter = () =>
      new DevicePresenceTimestampsService(rc.dataSource.getRepository(Device));

    it.each([
      ['la reciente primero, la atrasada despues', [2_000, 1_000]],
      ['la atrasada primero, la reciente despues', [1_000, 2_000]],
    ])('%s: gana la mas reciente', async (_title, offsets) => {
      const { device } = await rc.enrollDevice();
      const base = Date.now();

      // Un lock real sobre la fila (como el de PATCH /devices/:id o la
      // activacion): las dos escrituras quedan esperando en PostgreSQL.
      const holder = rc.dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      await holder.query(
        `SELECT id FROM "${rc.schema}"."devices" WHERE id = $1 FOR UPDATE`,
        [device.id],
      );

      const writers = offsets.map(() => freshWriter());

      for (const [index, offset] of offsets.entries()) {
        writers[index].recordConnected(device.id, new Date(base + offset));
        // Entra en la cola del lock en este orden.
        await waitFor(
          async () => (await rc.lockWaiters()) === index + 1,
          `escritura ${index} esperando el lock`,
        );
      }

      await holder.commitTransaction();
      await holder.release();

      await Promise.all(
        writers.map((writer) => writer.onApplicationShutdown()),
      );

      expect((await row(device.id)).lastConnectedAt).toEqual(
        new Date(base + 2_000),
      );
    });

    it('una escritura atrasada que llega despues no retrocede la fecha', async () => {
      const { device } = await rc.enrollDevice();
      const base = Date.now();

      const newer = freshWriter();
      newer.recordDisconnected(device.id, new Date(base + 5_000));
      await newer.onApplicationShutdown();

      const late = freshWriter();
      late.recordDisconnected(device.id, new Date(base));
      await late.onApplicationShutdown();

      expect((await row(device.id)).lastDisconnectedAt).toEqual(
        new Date(base + 5_000),
      );
    });
  });

  it('fallo real de PostgreSQL: la API ya muestra la fecha, se reintenta y queda persistida', async () => {
    const { device, token } = await rc.enrollDevice();
    const fn = `"${rc.schema}".reject_presence_write`;

    await rc.dataSource.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'escritura de presencia rechazada por la prueba';
      END $$`);
    await rc.dataSource.query(`
      CREATE TRIGGER reject_presence_write
        BEFORE UPDATE OF "lastConnectedAt" ON "${rc.schema}"."devices"
        FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

    try {
      await connected(rc.connectDevice(token));

      await waitFor(
        () => writes(device.id, 'lastConnectedAt') === 1,
        'primer intento',
      );
      await settle(100);

      // PostgreSQL lo rechazo: la fila no cambia, pero la API ya lo muestra.
      expect((await row(device.id)).lastConnectedAt).toBeNull();
      const shown = (await getDevice(device.id)).lastConnectedAt;
      expect(shown).not.toBeNull();
    } finally {
      await rc.dataSource.query(
        `DROP TRIGGER reject_presence_write ON "${rc.schema}"."devices"`,
      );
      await rc.dataSource.query(`DROP FUNCTION ${fn}()`);
    }

    // El reintento (a los PRESENCE_TIMESTAMP_RETRY_DELAYS_MS[0] ms) persiste
    // EL MISMO instante, no uno nuevo.
    const persisted = await waitForRow(
      device.id,
      (d) => d.lastConnectedAt !== null,
      'reintento persistido',
    );

    expect(writes(device.id, 'lastConnectedAt')).toBe(2);
    expect((await getDevice(device.id)).lastConnectedAt).toBe(
      persisted.lastConnectedAt!.toISOString(),
    );
    expect(PRESENCE_TIMESTAMP_RETRY_DELAYS_MS[0]).toBeLessThan(5_000);
  });

  it('GET /devices: una sola lectura de devices, sin consultas por dispositivo', async () => {
    for (let i = 0; i < 3; i++) await rc.enrollDevice();

    queries.length = 0;

    const response = await request(rc.http)
      .get('/devices')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    expect((response.body as DeviceBody[]).length).toBeGreaterThanOrEqual(3);

    const deviceReads = queries.filter(
      (query) =>
        /^SELECT/.test(query) && query.includes(`"${rc.schema}"."devices"`),
    );

    expect(deviceReads).toHaveLength(1);
    expect(presenceWrites).toEqual([]);
  });
});

/**
 * Reinicio del backend contra la MISMA base: lo persistido sobrevive y la
 * presencia (en memoria) se reconstruye vacia, OFFLINE.
 */
describe('Fechas de presencia tras reiniciar el backend', () => {
  it('apagado ordenado con la tablet conectada: registra la desconexion y el siguiente arranque la conserva', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;

    try {
      const admin = await first.seedTechnician([ValidRoles.admin]);
      const { device, token } = await first.enrollDevice();

      const socket = first.connectDevice(token);
      expect(await socket.outcome).toEqual({ connected: true });

      const { lastConnectedAt } = await (async () => {
        let current!: Device;
        await waitFor(
          async () =>
            (current = await first.deviceRow(device.id)).lastConnectedAt !==
            null,
          'conexion persistida',
        );
        return current;
      })();

      // `app.close()` con el socket ABIERTO: Socket.IO lo cierra y el apagado
      // espera a la escritura antes de cerrar TypeORM.
      await first.app.close();
      first.closeClients();

      second = await startRevocationApp({ schema: first.schema });
      const restarted = second;

      const persisted = await restarted.deviceRow(device.id);

      expect(persisted.lastConnectedAt).toEqual(lastConnectedAt);
      expect(persisted.lastDisconnectedAt).not.toBeNull();
      expect(persisted.lastDisconnectedAt!.getTime()).toBeGreaterThanOrEqual(
        lastConnectedAt!.getTime(),
      );

      const body = (
        await request(restarted.http)
          .get(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .expect(200)
      ).body as DeviceBody;

      // La presencia se reconstruye: nadie conectado a ESTA instancia.
      expect(body).toEqual(
        expect.objectContaining({
          isOnline: false,
          lastConnectedAt: lastConnectedAt!.toISOString(),
          lastDisconnectedAt: persisted.lastDisconnectedAt!.toISOString(),
        }),
      );

      // Y vuelve a conectar sobre el nuevo proceso.
      const again = restarted.connectDevice(token);
      expect(await again.outcome).toEqual({ connected: true });

      await waitFor(
        async () =>
          (await restarted.deviceRow(device.id)).lastConnectedAt!.getTime() >
          lastConnectedAt!.getTime(),
        'conexion tras el reinicio',
      );
    } finally {
      // El segundo arranque borra el esquema compartido al cerrar.
      if (second) await second.close();
    }
  });
});
