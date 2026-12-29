import { config as loadEnv } from 'dotenv';
import { randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import {
  APPLICATION_CATALOG_ENTRIES,
  ApplicationCatalog,
} from '../src/devices/applications/application-catalog';
import {
  DEVICE_APPLICATIONS_RATE_LIMITED,
  DEVICE_APPLICATIONS_UNKNOWN_PACKAGE,
} from '../src/devices/applications/device-applications.errors';
import { DeviceApplicationsService } from '../src/devices/applications/device-applications.service';
import { DEVICE_NOT_FOUND } from '../src/devices/device-administration.errors';
import { Device } from '../src/devices/entities/device.entity';
import { DevicePresenceService } from '../src/devices/presence/device-presence.service';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { parkTransactions } from './support/park-transaction';
import {
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  waitFor,
} from './support/revocation-app';

/**
 * Inventario de aplicaciones por dispositivo (`PUT /device/applications` y
 * `GET /devices/:id/applications`) contra PostgreSQL REAL, con los modulos de
 * produccion y la autenticacion real de los dos tipos de identidad.
 *
 * Las carreras con la revocacion se reproducen de forma DETERMINISTA con
 * `parkTransactions`: la transaccion REAL queda detenida a mitad de camino, con
 * sus locks, hasta que la prueba la suelta.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

interface Item {
  packageId: string;
  installed: boolean;
  versionName?: string | null;
  versionCode?: string | null;
}

interface ReportBody {
  applied: boolean;
  reportedAt: string;
}

interface ShownApplication {
  name: string;
  state: 'INSTALLED' | 'NOT_DETECTED' | 'UNKNOWN';
  versionName: string | null;
  versionCode: string | null;
}

interface InventoryBody {
  status: 'NEVER_REPORTED' | 'REPORTED';
  reportedAt: string | null;
  applications: ShownApplication[];
}

interface Enrolled {
  device: Device;
  secret: string;
  token: string;
}

/** Lo que tenia instalado la tablet de pruebas el 2026-12-23. */
const TABLET: Item[] = [
  {
    packageId: 'com.dramirez.st.remoto',
    versionName: '5.1.1',
    versionCode: '53',
  },
  {
    packageId: 'com.dramirez.jaguar2',
    versionName: '3.4.1',
    versionCode: '18',
  },
  {
    packageId: 'com.dramirez.haciendawifi',
    versionName: '3.0.4',
    versionCode: '27',
  },
  { packageId: 'com.dramirez.yaguar', versionName: '3.0.1', versionCode: '26' },
  {
    packageId: 'com.dramirez.jaguarblewifi',
    versionName: '3.3.9',
    versionCode: '19',
  },
  {
    packageId: 'com.dramirez.agropen_hook',
    versionName: '3.0.5',
    versionCode: '17',
  },
  {
    packageId: 'com.dramirez.st7mixer',
    versionName: '2.0.1',
    versionCode: '14',
  },
  {
    packageId: 'com.dramirez.st_hacienda_palermo',
    versionName: '3.1.0',
    versionCode: '19',
  },
  {
    packageId: 'com.dramirez.nueveplatoscestari',
    versionName: '1.0.1',
    versionCode: '1',
  },
].map((item) => ({ ...item, installed: true }));

/** Una version vieja de Asistencia remota que solo conoce tres paquetes. */
const PARTIAL: Item[] = [
  {
    packageId: 'com.dramirez.jaguar2',
    installed: true,
    versionName: '3.4.1',
    versionCode: '18',
  },
  { packageId: 'com.dramirez.yaguar', installed: false },
  { packageId: 'com.dramirez.st.remoto', installed: true },
];

const CATALOG = new ApplicationCatalog(APPLICATION_CATALOG_ENTRIES);

const nameOf = (packageId: string): string =>
  CATALOG.applications.find((entry) => entry.packageId === packageId)!.name;

/**
 * Lo que tiene que mostrar la consola si el inventario guardado es `sent`
 * (`null`: nunca recibido), con el catalogo de produccion.
 */
const shownFor = (sent: Item[] | null): ShownApplication[] =>
  CATALOG.applications.map(({ packageId, name }) => {
    const item = sent?.find((candidate) => candidate.packageId === packageId);

    if (!item)
      return { name, state: 'UNKNOWN', versionName: null, versionCode: null };

    return item.installed
      ? {
          name,
          state: 'INSTALLED',
          versionName: item.versionName ?? null,
          versionCode: item.versionCode ?? null,
        }
      : { name, state: 'NOT_DETECTED', versionName: null, versionCode: null };
  });

const INVENTORY_WRITE =
  /^(INSERT INTO|DELETE FROM|UPDATE)\s+\S*"device_application(s|_inventories)"/;
const LOCKING_DEVICE_READ = /FROM\s+\S*"devices".*FOR NO KEY UPDATE/s;

describe('Inventario de aplicaciones (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];

  const onQuery = (query: string, parameters: unknown[] = []) =>
    queries.push({ query, parameters });

  const inventoryWrites = () =>
    queries.filter(({ query }) => INVENTORY_WRITE.test(query.trim())).length;

  /** Flujo REAL: alta por un admin, codigo, activacion y login de la tablet. */
  const enrollForReal = async (app: RevocationApp = rc): Promise<Enrolled> => {
    const by =
      app === rc ? admin : await app.seedTechnician([ValidRoles.admin]);
    const created = await request(app.http)
      .post('/devices')
      .set('Authorization', `Bearer ${by.token}`)
      .send({ name: `Tablet ${randomInt(0, 1_000_000)}` })
      .expect(201);

    const device = created.body as Device;
    const secret = await app.reEnroll(by, device);

    return { device, secret, token: await app.loginDevice(device.id, secret) };
  };

  /** Envia la peticion YA (supertest es perezoso hasta el primer `then`). */
  const report = (token: string, body: unknown, app: RevocationApp = rc) =>
    request(app.http)
      .put('/device/applications')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object)
      .then((response) => response);

  const reportItems = (token: string, applications: Item[]) =>
    report(token, { applications });

  const inventoryOf = (
    deviceId: string,
    by: Technician = admin,
    app: RevocationApp = rc,
  ) =>
    request(app.http)
      .get(`/devices/${deviceId}/applications`)
      .set('Authorization', `Bearer ${by.token}`)
      .then((response) => response);

  const shown = async (
    deviceId: string,
    by: Technician = admin,
    app: RevocationApp = rc,
  ): Promise<InventoryBody> => {
    const response = await inventoryOf(deviceId, by, app);
    expect(response.status).toBe(200);
    return response.body as InventoryBody;
  };

  /** Lo guardado, tal cual, para comparar con lo enviado. */
  const stored = async (deviceId: string) => {
    const header = await rc.dataSource.query<Array<{ reportedAt: Date }>>(
      `SELECT "reportedAt" FROM "${rc.schema}"."device_application_inventories" WHERE "deviceId" = $1`,
      [deviceId],
    );
    const rows = await rc.dataSource.query<Item[]>(
      `SELECT "packageId", installed, "versionName", "versionCode"
         FROM "${rc.schema}"."device_applications" WHERE "deviceId" = $1 ORDER BY "packageId"`,
      [deviceId],
    );

    return { reportedAt: header[0]?.reportedAt ?? null, rows };
  };

  /** Lo que se guarda de `items`: sin version para lo no instalado. */
  const rowsOf = (items: Item[]) =>
    items
      .map((item) => ({
        packageId: item.packageId,
        installed: item.installed,
        versionName: item.installed ? (item.versionName ?? null) : null,
        versionCode: item.installed ? (item.versionCode ?? null) : null,
      }))
      .sort((a, b) => (a.packageId < b.packageId ? -1 : 1));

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

  describe('lo que se guarda y lo que ve la consola', () => {
    it('nunca recibido: NEVER_REPORTED, reportedAt null, todo UNKNOWN y ninguna fila', async () => {
      const { device } = await enrollForReal();

      expect(await shown(device.id)).toEqual({
        status: 'NEVER_REPORTED',
        reportedAt: null,
        applications: shownFor(null),
      });
      expect(await stored(device.id)).toEqual({ reportedAt: null, rows: [] });
    });

    it('primer inventario: lock de la fila, hora del servidor, filas exactas y updatedAt intacto', async () => {
      const { device, token } = await enrollForReal();
      const before = await rc.deviceRow(device.id);
      const sentAt = Date.now();
      queries.length = 0;

      const response = await reportItems(token, TABLET);

      expect(response.status).toBe(200);
      const body = response.body as ReportBody;
      expect(body).toEqual({
        applied: true,
        reportedAt: expect.any(String) as string,
      });
      expect(new Date(body.reportedAt).getTime()).toBeGreaterThanOrEqual(
        sentAt,
      );
      expect(new Date(body.reportedAt).getTime()).toBeLessThanOrEqual(
        Date.now(),
      );
      expect(JSON.stringify(body)).not.toMatch(/com\.dramirez|packageId|name/);

      // Lo guardado es exactamente lo respondido (la suite corre fuera de UTC a
      // proposito: un desfase de zona horaria se veria aqui).
      const saved = await stored(device.id);
      expect(saved.reportedAt.toISOString()).toBe(body.reportedAt);
      expect(saved.rows).toEqual(rowsOf(TABLET));
      expect(queries.some(({ query }) => LOCKING_DEVICE_READ.test(query))).toBe(
        true,
      );

      // Un inventario no es una edicion del dispositivo.
      expect(await rc.deviceRow(device.id)).toEqual(before);

      expect(await shown(device.id)).toEqual({
        status: 'REPORTED',
        reportedAt: body.reportedAt,
        applications: shownFor(TABLET),
      });
    });

    it('comprobacion vacia: REPORTED, ninguna instalada, distinto de nunca recibido', async () => {
      const { device, token } = await enrollForReal();
      const none = CATALOG.applications.map(({ packageId }) => ({
        packageId,
        installed: false,
      }));

      expect((await reportItems(token, none)).status).toBe(200);

      const inventory = await shown(device.id);
      expect(inventory.status).toBe('REPORTED');
      expect(inventory.reportedAt).not.toBeNull();
      expect(inventory.applications.map(({ state }) => state)).toEqual(
        Array(CATALOG.applications.length).fill('NOT_DETECTED'),
      );
    });

    it('parcial (version vieja de Asistencia remota): lo no consultado es UNKNOWN, nunca NOT_DETECTED', async () => {
      const { device, token } = await enrollForReal();

      expect((await reportItems(token, PARTIAL)).status).toBe(200);

      const inventory = await shown(device.id);
      expect(inventory.applications).toEqual(shownFor(PARTIAL));
      expect(
        inventory.applications.filter(({ state }) => state === 'UNKNOWN'),
      ).toHaveLength(CATALOG.applications.length - PARTIAL.length);
      expect(
        inventory.applications.find(
          ({ name }) => name === nameOf('com.dramirez.yaguar'),
        )!.state,
      ).toBe('NOT_DETECTED');
      expect(
        inventory.applications.find(
          ({ name }) => name === nameOf('com.dramirez.st.remoto'),
        ),
      ).toEqual({
        name: nameOf('com.dramirez.st.remoto'),
        state: 'INSTALLED',
        versionName: null,
        versionCode: null,
      });
    });

    it('cada inventario reemplaza al anterior entero: version nueva, desinstalada y no consultada', async () => {
      const { device, token } = await enrollForReal();
      const first = (await reportItems(token, TABLET)).body as ReportBody;
      await settle(5);

      const second: Item[] = [
        // Actualizada.
        {
          packageId: 'com.dramirez.jaguar2',
          installed: true,
          versionName: '3.4.2',
          versionCode: '19',
        },
        // Desinstalada.
        { packageId: 'com.dramirez.yaguar', installed: false },
        // Igual.
        {
          packageId: 'com.dramirez.st.remoto',
          installed: true,
          versionName: '5.1.1',
          versionCode: '53',
        },
        // El resto ya no se consulto (otra version de la aplicacion).
      ];
      const response = await reportItems(token, second);

      expect(response.status).toBe(200);
      const body = response.body as ReportBody;
      expect(new Date(body.reportedAt).getTime()).toBeGreaterThan(
        new Date(first.reportedAt).getTime(),
      );

      expect((await stored(device.id)).rows).toEqual(rowsOf(second));
      expect(await shown(device.id)).toEqual({
        status: 'REPORTED',
        reportedAt: body.reportedAt,
        applications: shownFor(second),
      });
    });

    it('reintento identico: seguro, mismas filas, reportedAt avanza', async () => {
      const { device, token } = await enrollForReal();
      const first = (await reportItems(token, PARTIAL)).body as ReportBody;
      await settle(5);
      const retry = (await reportItems(token, PARTIAL)).body as ReportBody;

      expect(retry.applied).toBe(true);
      expect(new Date(retry.reportedAt).getTime()).toBeGreaterThan(
        new Date(first.reportedAt).getTime(),
      );
      expect((await stored(device.id)).rows).toEqual(rowsOf(PARTIAL));
    });

    it('aislamiento: cada dispositivo solo escribe y ve su propio inventario', async () => {
      const a = await enrollForReal();
      const b = await enrollForReal();

      await reportItems(a.token, TABLET);
      await reportItems(b.token, PARTIAL);

      expect((await stored(a.device.id)).rows).toEqual(rowsOf(TABLET));
      expect((await stored(b.device.id)).rows).toEqual(rowsOf(PARTIAL));
      expect((await shown(a.device.id)).applications).toEqual(shownFor(TABLET));
      expect((await shown(b.device.id)).applications).toEqual(
        shownFor(PARTIAL),
      );

      const c = await enrollForReal();
      expect((await shown(c.device.id)).status).toBe('NEVER_REPORTED');
    });
  });

  describe('lo que se rechaza', () => {
    it('paquetes que no estan en el catalogo: 400 con codigo, y no se guarda NADA (ni los conocidos)', async () => {
      const { device, token } = await enrollForReal();
      await reportItems(token, PARTIAL);
      const before = await stored(device.id);
      queries.length = 0;

      for (const unknown of [
        'com.dramirez.medidasequipos.debug',
        'com.dramirez.balanzagarra.debug',
        'com.dramirez.teamflow',
        'com.dramirez.jaguar2.debug',
        'com.example.other',
      ]) {
        const response = await reportItems(token, [
          ...TABLET,
          { packageId: unknown, installed: true, versionName: '1.0.0' },
        ]);

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          statusCode: 400,
          code: DEVICE_APPLICATIONS_UNKNOWN_PACKAGE,
          message: 'Unknown application packages',
          error: 'Bad Request',
          unknownPackageIds: [unknown],
        });
      }

      expect(inventoryWrites()).toBe(0);
      expect(await stored(device.id)).toEqual(before);
    });

    it('datos invalidos: 400 sin escribir nada', async () => {
      const { device, token } = await enrollForReal();
      queries.length = 0;

      const jaguar = { packageId: 'com.dramirez.jaguar2', installed: true };

      for (const body of [
        {},
        { applications: [] },
        { applications: [jaguar, { ...jaguar, installed: false }] },
        { applications: [{ ...jaguar, name: 'Otro nombre' }] },
        { applications: [jaguar], deviceId: device.id },
        { applications: [{ ...jaguar, installed: false, versionName: '1.0' }] },
        { applications: [{ ...jaguar, installed: 'true' }] },
        { applications: [{ ...jaguar, versionCode: 18 }] },
        { applications: [{ ...jaguar, packageId: 'com.dramirez.jaguar 2' }] },
        { applications: [{ ...jaguar, packageId: `com.${'a'.repeat(300)}` }] },
        { applications: [jaguar, [jaguar]] },
        { applications: [jaguar, null] },
        {
          applications: Array.from({ length: 101 }, (_, index) => ({
            packageId: `com.example.a${index}`,
            installed: false,
          })),
        },
        [jaguar],
      ])
        expect((await report(token, body)).status).toBe(400);

      // Un cuerpo que no es JSON valido tampoco llega a ningun lado.
      const broken = await request(rc.http)
        .put('/device/applications')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .send('{"applications": [');
      expect(broken.status).toBe(400);

      expect(inventoryWrites()).toBe(0);
      expect(await stored(device.id)).toEqual({ reportedAt: null, rows: [] });
    });

    it('PostgreSQL garantiza que no haya version sin instalar ni paquetes sin inventario', async () => {
      const { device, token } = await enrollForReal();
      await reportItems(token, PARTIAL);

      await expect(
        rc.dataSource.query(
          `UPDATE "${rc.schema}"."device_applications" SET "versionName" = '1.0' WHERE "deviceId" = $1 AND NOT installed`,
          [device.id],
        ),
      ).rejects.toMatchObject({
        driverError: expect.objectContaining({
          code: '23514',
          constraint: 'CHK_device_applications_version_when_installed',
        }) as unknown,
      });

      const other = await enrollForReal();
      await expect(
        rc.dataSource.query(
          `INSERT INTO "${rc.schema}"."device_applications" ("deviceId", "packageId", installed) VALUES ($1, 'com.dramirez.x', false)`,
          [other.device.id],
        ),
      ).rejects.toMatchObject({
        driverError: expect.objectContaining({
          code: '23503',
          constraint: 'FK_device_applications_inventory',
        }) as unknown,
      });

      await expect(
        rc.dataSource.query(
          `INSERT INTO "${rc.schema}"."device_applications" ("deviceId", "packageId", installed) VALUES ($1, 'com.dramirez.jaguar2', false)`,
          [device.id],
        ),
      ).rejects.toMatchObject({
        driverError: expect.objectContaining({
          code: '23505',
          constraint: 'PK_device_applications',
        }) as unknown,
      });
    });
  });

  describe('autenticacion y autorizacion', () => {
    it('PUT: sin token o con el JWT de un tecnico o un admin, 401', async () => {
      const technician = await rc.seedTechnician([ValidRoles.tecnico]);
      const body = { applications: PARTIAL };

      expect(
        (await request(rc.http).put('/device/applications').send(body)).status,
      ).toBe(401);
      expect((await report(technician.token, body)).status).toBe(401);
      expect((await report(admin.token, body)).status).toBe(401);
    });

    it('GET: admin y tecnico leen; sales y user 403; un Device JWT o nada, 401', async () => {
      const { device, token } = await enrollForReal();
      await reportItems(token, TABLET);

      const technician = await rc.seedTechnician([ValidRoles.tecnico]);
      const sales = await rc.seedTechnician([ValidRoles.sales]);
      const user = await rc.seedTechnician([ValidRoles.user]);

      const byAdmin = await shown(device.id, admin);
      const byTechnician = await shown(device.id, technician);
      expect(byTechnician).toEqual(byAdmin);
      expect(byAdmin.applications).toEqual(shownFor(TABLET));

      expect((await inventoryOf(device.id, sales)).status).toBe(403);
      expect((await inventoryOf(device.id, user)).status).toBe(403);
      expect(
        (
          await request(rc.http)
            .get(`/devices/${device.id}/applications`)
            .set('Authorization', `Bearer ${token}`)
        ).status,
      ).toBe(401);
      expect(
        (await request(rc.http).get(`/devices/${device.id}/applications`))
          .status,
      ).toBe(401);
    });

    it('GET: un id que no es UUID 400; uno que no existe 404 DEVICE_NOT_FOUND', async () => {
      expect(
        (
          await request(rc.http)
            .get('/devices/no-es-un-uuid/applications')
            .set('Authorization', `Bearer ${admin.token}`)
        ).status,
      ).toBe(400);

      const missing = await inventoryOf(randomUUID());
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual(
        expect.objectContaining({ code: DEVICE_NOT_FOUND }),
      );
    });

    it('ninguna respuesta para la consola lleva un packageId', async () => {
      const { device, token } = await enrollForReal();
      await reportItems(token, TABLET);

      const inventory = await inventoryOf(device.id);
      const deviceBody = await request(rc.http)
        .get(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`);
      const list = await request(rc.http)
        .get('/devices')
        .set('Authorization', `Bearer ${admin.token}`);

      for (const response of [inventory, deviceBody, list]) {
        expect(response.status).toBe(200);
        expect(JSON.stringify(response.body)).not.toMatch(
          /com\.dramirez|packageId/,
        );
      }
      for (const application of (inventory.body as InventoryBody).applications)
        expect(Object.keys(application).sort()).toEqual([
          'name',
          'state',
          'versionCode',
          'versionName',
        ]);
    });
  });

  describe('deshabilitar, eliminar, re-enrolar y perder la conexion', () => {
    it('deshabilitado: la tablet recibe 401, el inventario se conserva y se lee; rehabilitado vuelve a informar', async () => {
      const { device, token } = await enrollForReal();
      const reported = (await reportItems(token, TABLET)).body as ReportBody;

      await request(rc.http)
        .patch(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ isActive: false })
        .expect(200);

      queries.length = 0;
      expect((await reportItems(token, PARTIAL)).status).toBe(401);
      expect(inventoryWrites()).toBe(0);

      expect(await shown(device.id)).toEqual({
        status: 'REPORTED',
        reportedAt: reported.reportedAt,
        applications: shownFor(TABLET),
      });

      await request(rc.http)
        .patch(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ isActive: true })
        .expect(200);

      expect((await reportItems(token, PARTIAL)).status).toBe(200);
      expect((await shown(device.id)).applications).toEqual(shownFor(PARTIAL));
    });

    it('eliminado: la consola recibe 404, la tablet 401, y las filas quedan en PostgreSQL', async () => {
      const { device, token } = await enrollForReal();
      await reportItems(token, TABLET);

      await request(rc.http)
        .delete(`/devices/${device.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(204);

      const response = await inventoryOf(device.id);
      expect(response.status).toBe(404);
      expect(response.body).toEqual(
        expect.objectContaining({ code: DEVICE_NOT_FOUND }),
      );
      expect((await reportItems(token, PARTIAL)).status).toBe(401);
      expect((await stored(device.id)).rows).toEqual(rowsOf(TABLET));
    });

    it('re-enrolado: la credencial vieja da 401, el inventario se conserva y el primero de la nueva lo reemplaza entero', async () => {
      const { device, token: oldToken } = await enrollForReal();
      const old = (await reportItems(oldToken, TABLET)).body as ReportBody;

      const secret = await rc.reEnroll(admin, device);
      const newToken = await rc.loginDevice(device.id, secret);

      expect((await reportItems(oldToken, PARTIAL)).status).toBe(401);
      expect(await shown(device.id)).toEqual({
        status: 'REPORTED',
        reportedAt: old.reportedAt,
        applications: shownFor(TABLET),
      });

      expect((await reportItems(newToken, PARTIAL)).status).toBe(200);
      expect((await shown(device.id)).applications).toEqual(shownFor(PARTIAL));
      expect((await stored(device.id)).rows).toEqual(rowsOf(PARTIAL));
    });

    it('conectada y en sesion: informar no toca presencia, sesion ni eventos; al desconectarse el inventario sigue', async () => {
      const { device, token } = await enrollForReal();
      const technician = await rc.seedTechnician([ValidRoles.tecnico]);

      const tablet = rc.connectDevice(token);
      expect(await tablet.outcome).toEqual({ connected: true });
      const consoleSocket = rc.connectTechnician(technician.token);
      expect(await consoleSocket.outcome).toEqual({ connected: true });
      await waitFor(
        async () => (await rc.deviceRow(device.id)).lastConnectedAt !== null,
        'conexion persistida',
      );

      const supportRequest = await rc.seedAcceptedRequest(
        device.id,
        technician.user.id,
      );
      const sessionId = await rc.createSession(technician, supportRequest.id);
      await settle(200);

      const sessionBefore = await rc.sessionRow(sessionId);
      const deviceBefore = await rc.deviceRow(device.id);
      const count = (socket: typeof tablet) =>
        [...socket.events.keys()].map(
          (key) => `${key}:${socket.received(key).length}`,
        );
      const eventsBefore = {
        tablet: count(tablet),
        console: count(consoleSocket),
      };

      expect((await reportItems(token, TABLET)).status).toBe(200);
      await settle(300);

      expect(await rc.sessionRow(sessionId)).toEqual(sessionBefore);
      expect(sessionBefore.status).toBe(RemoteSessionStatus.CONNECTING);
      expect(await rc.deviceRow(device.id)).toEqual(deviceBefore);
      expect(rc.app.get(DevicePresenceService).isOnline(device.id)).toBe(true);
      expect({ tablet: count(tablet), console: count(consoleSocket) }).toEqual(
        eventsBefore,
      );

      tablet.client.close();
      await waitFor(
        async () => (await rc.deviceRow(device.id)).lastDisconnectedAt !== null,
        'desconexion persistida',
      );

      expect((await shown(device.id)).applications).toEqual(shownFor(TABLET));
    });
  });

  describe('revocacion concurrente (transacciones reales detenidas a mitad)', () => {
    it('desactivacion EN CURSO cuando llega el inventario: espera su commit, 401 y nada guardado', async () => {
      const { device, token } = await enrollForReal();
      const parked = await parkTransactions(rc, 'devices', 'isActive');

      try {
        const deactivation = request(rc.http)
          .patch(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ isActive: false })
          .then((r) => r);
        await waitForLockWaiters(1, 'desactivacion detenida');

        const reporting = reportItems(token, TABLET);
        await waitForLockWaiters(2, 'inventario esperando la fila');

        await parked.release();

        expect((await deactivation).status).toBe(200);
        expect((await reporting).status).toBe(401);
      } finally {
        await parked.release();
        await parked.drop();
      }

      expect(await stored(device.id)).toEqual({ reportedAt: null, rows: [] });
    });

    it('re-enrolamiento EN CURSO: el inventario de la credencial vieja espera su commit y da 401', async () => {
      const { device, token: oldToken } = await enrollForReal();
      const code = await request(rc.http)
        .post(`/devices/${device.id}/enrollment`)
        .set('Authorization', `Bearer ${admin.token}`)
        .expect(201);
      const parked = await parkTransactions(
        rc,
        'device_credentials',
        'revokedAt',
      );

      try {
        const activation = request(rc.http)
          .post('/device-enrollment/activate')
          .set(
            'X-Forwarded-For',
            `198.19.${randomInt(0, 256)}.${randomInt(0, 256)}`,
          )
          .send({
            publicId: device.publicId,
            code: (code.body as { enrollmentCode: string }).enrollmentCode,
          })
          .then((r) => r);
        await waitForLockWaiters(1, 'activacion detenida');

        const reporting = reportItems(oldToken, TABLET);
        await waitForLockWaiters(2, 'inventario esperando la fila');

        await parked.release();

        expect((await activation).status).toBe(200);
        expect((await reporting).status).toBe(401);
      } finally {
        await parked.release();
        await parked.drop();
      }

      expect(await stored(device.id)).toEqual({ reportedAt: null, rows: [] });
    });

    it('inventario EN CURSO cuando llega la desactivacion: se guarda antes, la desactivacion espera y despues 401', async () => {
      const { device, token } = await enrollForReal();
      // Con un inventario ya guardado, el siguiente actualiza la cabecera: ahi
      // queda detenido, con la fila del dispositivo bloqueada.
      await reportItems(token, PARTIAL);
      const parked = await parkTransactions(
        rc,
        'device_application_inventories',
        'reportedAt',
      );

      try {
        const reporting = reportItems(token, TABLET);
        await waitForLockWaiters(1, 'inventario detenido');

        const deactivation = request(rc.http)
          .patch(`/devices/${device.id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .send({ isActive: false })
          .then((r) => r);
        await waitForLockWaiters(2, 'desactivacion esperando la fila');

        await parked.release();

        const reported = await reporting;
        expect(reported.status).toBe(200);
        expect((reported.body as ReportBody).applied).toBe(true);
        expect((await deactivation).status).toBe(200);
      } finally {
        await parked.release();
        await parked.drop();
      }

      expect((await stored(device.id)).rows).toEqual(rowsOf(TABLET));

      queries.length = 0;
      expect((await reportItems(token, PARTIAL)).status).toBe(401);
      expect(inventoryWrites()).toBe(0);
      expect((await stored(device.id)).rows).toEqual(rowsOf(TABLET));
    });
  });

  describe('reintentos y concurrencia', () => {
    it('inventarios simultaneos del mismo dispositivo: todos 200, sin deadlocks, y queda uno entero, el ultimo recibido', async () => {
      const { device, token } = await enrollForReal();
      const bodies = Array.from({ length: 8 }, (_, index) => [
        {
          packageId: 'com.dramirez.jaguar2',
          installed: true,
          versionName: `3.4.${index}`,
          versionCode: String(20 + index),
        },
        ...(index % 2 === 0
          ? [{ packageId: 'com.dramirez.yaguar', installed: false }]
          : []),
      ]);

      const responses = await Promise.all(
        bodies.map((items) => reportItems(token, items)),
      );

      expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));

      const results = responses.map((r) => r.body as ReportBody);
      const applied = results.filter(({ applied: done }) => done);
      expect(applied.length).toBeGreaterThanOrEqual(1);

      const latest = applied.reduce((a, b) =>
        new Date(a.reportedAt) >= new Date(b.reportedAt) ? a : b,
      );
      const saved = await stored(device.id);
      expect(saved.reportedAt.toISOString()).toBe(latest.reportedAt);

      // Las filas guardadas son EXACTAMENTE las de uno de los inventarios
      // aplicados con esa hora (dos en el mismo milisegundo empatan).
      const candidates = bodies.filter(
        (_, index) =>
          results[index].applied &&
          results[index].reportedAt === latest.reportedAt,
      );
      expect(candidates.map(rowsOf)).toContainEqual(saved.rows);

      // Uno descartado devuelve la hora de lo que habia guardado entonces, que
      // es posterior a la suya.
      for (const result of results.filter(({ applied: done }) => !done))
        expect(applied.map(({ reportedAt }) => reportedAt)).toContain(
          result.reportedAt,
        );
    });

    it.each([
      ['el reciente toma el lock primero', [2_000, 1_000]],
      ['el antiguo toma el lock primero', [1_000, 2_000]],
    ])(
      'orden con un lock real (%s): queda el recibido despues, en los dos ordenes',
      async (_title, offsets) => {
        const { device } = await enrollForReal();
        const [{ id: credentialId }] = await rc.dataSource.query<
          Array<{ id: string }>
        >(
          `SELECT id FROM "${rc.schema}"."device_credentials" WHERE "deviceId" = $1 AND "revokedAt" IS NULL`,
          [device.id],
        );
        const service = rc.app.get(DeviceApplicationsService);
        const base = Date.now();
        const itemsAt = (offset: number): Item[] => [
          {
            packageId: 'com.dramirez.jaguar2',
            installed: true,
            versionName: `v${offset}`,
          },
          ...(offset === 1_000
            ? [{ packageId: 'com.dramirez.yaguar', installed: true }]
            : []),
        ];

        const holder = rc.dataSource.createQueryRunner();
        await holder.connect();
        await holder.startTransaction();
        await holder.query(
          `SELECT id FROM "${rc.schema}"."devices" WHERE id = $1 FOR UPDATE`,
          [device.id],
        );

        const pending: Array<Promise<{ applied: boolean }>> = [];

        try {
          for (const [index, offset] of offsets.entries()) {
            pending.push(
              service.report(
                { deviceId: device.id, credentialId },
                { applications: itemsAt(offset) },
                new Date(base + offset),
              ),
            );
            await waitForLockWaiters(index + 1, `inventario ${index} en cola`);
          }
        } finally {
          await holder.commitTransaction();
          await holder.release();
        }

        const results = await Promise.all(pending);
        const saved = await stored(device.id);

        expect(saved.reportedAt).toEqual(new Date(base + 2_000));
        // Entero el de 2000: sin la fila de `yaguar`, que solo traia el de 1000.
        expect(saved.rows).toEqual(rowsOf(itemsAt(2_000)));

        const olderIndex = offsets.indexOf(1_000);
        expect(results[olderIndex].applied).toBe(olderIndex === 0);
        expect(results[offsets.indexOf(2_000)].applied).toBe(true);
      },
    );

    it('limite: el 11o inventario seguido da 429 con codigo y no escribe; otro dispositivo no se ve afectado', async () => {
      const { device, token } = await enrollForReal();

      for (let i = 0; i < 10; i++)
        expect((await reportItems(token, PARTIAL)).status).toBe(200);

      queries.length = 0;
      const limited = await reportItems(token, TABLET);

      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({
        statusCode: 429,
        code: DEVICE_APPLICATIONS_RATE_LIMITED,
        message: 'Too many application inventories',
        error: 'Too Many Requests',
        retryAfterSeconds: expect.any(Number) as number,
      });
      expect(inventoryWrites()).toBe(0);
      expect((await stored(device.id)).rows).toEqual(rowsOf(PARTIAL));

      const other = await enrollForReal();
      expect((await reportItems(other.token, PARTIAL)).status).toBe(200);
    });

    it('fallo real de PostgreSQL a mitad: 500 sin el mensaje del driver y el inventario anterior intacto', async () => {
      const { device, token } = await enrollForReal();
      const previous = (await reportItems(token, PARTIAL)).body as ReportBody;
      const fn = `"${rc.schema}".reject_inventory_rows`;

      await rc.dataSource.query(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'inventario rechazado por la prueba';
        END $$`);
      await rc.dataSource.query(`
        CREATE TRIGGER reject_inventory_rows
          BEFORE INSERT ON "${rc.schema}"."device_applications"
          FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

      try {
        const failed = await reportItems(token, TABLET);

        expect(failed.status).toBe(500);
        expect(JSON.stringify(failed.body)).not.toContain('rechazado');
        expect(failed.body).not.toHaveProperty('applied');
      } finally {
        await rc.dataSource.query(
          `DROP TRIGGER reject_inventory_rows ON "${rc.schema}"."device_applications"`,
        );
        await rc.dataSource.query(`DROP FUNCTION ${fn}()`);
      }

      // Ni la cabecera nueva ni el borrado de las filas viejas quedaron.
      const saved = await stored(device.id);
      expect(saved.reportedAt.toISOString()).toBe(previous.reportedAt);
      expect(saved.rows).toEqual(rowsOf(PARTIAL));

      expect((await reportItems(token, TABLET)).status).toBe(200);
    });
  });
});

/**
 * DDL que cambia el esquema. `CREATE EXTENSION IF NOT EXISTS "uuid-ossp"` no
 * cuenta: TypeORM lo envia en CADA arranque.
 */
const isSchemaChange = (query: string): boolean =>
  /^\s*(ALTER|CREATE|DROP)\b/i.test(query) &&
  !/^\s*CREATE EXTENSION IF NOT EXISTS/i.test(query);

/** Reinicios del backend contra la MISMA base. */
describe('Inventario de aplicaciones tras reiniciar el backend', () => {
  const login = async (app: RevocationApp) => {
    const admin = await app.seedTechnician([ValidRoles.admin]);
    const enrolled = await app.enrollDevice();
    return { admin, ...enrolled };
  };

  const put = (app: RevocationApp, token: string, applications: Item[]) =>
    request(app.http)
      .put('/device/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({ applications });

  const get = async (app: RevocationApp, token: string, deviceId: string) =>
    (
      await request(app.http)
        .get(`/devices/${deviceId}/applications`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200)
    ).body as InventoryBody;

  it('el inventario persiste y el mismo Device JWT sigue informando', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;

    try {
      const { admin, device, token } = await login(first);
      const reported = (await put(first, token, TABLET).expect(200))
        .body as ReportBody;

      await first.app.close();
      first.closeClients();
      second = await startRevocationApp({ schema: first.schema });

      expect(await get(second, admin.token, device.id)).toEqual({
        status: 'REPORTED',
        reportedAt: reported.reportedAt,
        applications: shownFor(TABLET),
      });

      await put(second, token, PARTIAL).expect(200);
      expect((await get(second, admin.token, device.id)).applications).toEqual(
        shownFor(PARTIAL),
      );
    } finally {
      if (second) await second.close();
    }
  });

  it('nombres del catalogo: corregir un nombre corrige lo ya guardado; una entrada nueva sale UNKNOWN; una quitada ni se muestra ni se acepta', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;

    try {
      const { admin, device, token } = await login(first);
      await put(first, token, TABLET).expect(200);

      await first.app.close();
      first.closeClients();

      // Otro catalogo, como si se hubiera cambiado el fichero y redesplegado:
      // `jaguar2` con otro nombre, `yaguar` quitado y una aplicacion nueva.
      const changed = new ApplicationCatalog([
        ...APPLICATION_CATALOG_ENTRIES.filter(
          ({ packageId }) =>
            packageId !== 'com.dramirez.jaguar2' &&
            packageId !== 'com.dramirez.yaguar',
        ),
        { packageId: 'com.dramirez.jaguar2', name: 'Jaguar Bluetooth' },
        { packageId: 'com.dramirez.nueva', name: 'Aplicacion Nueva' },
      ]);
      second = await startRevocationApp({
        schema: first.schema,
        overrides: [{ provide: ApplicationCatalog, useValue: changed }],
      });

      const inventory = await get(second, admin.token, device.id);
      const names = inventory.applications.map(({ name }) => name);

      expect(names).toEqual(changed.applications.map(({ name }) => name));
      expect(names).not.toContain('Jaguar BT');
      expect(names).not.toContain(nameOf('com.dramirez.yaguar'));
      expect(
        inventory.applications.find(({ name }) => name === 'Jaguar Bluetooth'),
      ).toEqual({
        name: 'Jaguar Bluetooth',
        state: 'INSTALLED',
        versionName: '3.4.1',
        versionCode: '18',
      });
      expect(
        inventory.applications.find(({ name }) => name === 'Aplicacion Nueva')!
          .state,
      ).toBe('UNKNOWN');
      expect(JSON.stringify(inventory)).not.toMatch(/com\.dramirez/);

      // La tablet todavia consulta `yaguar`: ese inventario ya no se acepta.
      const rejected = await put(second, token, TABLET);
      expect(rejected.status).toBe(400);
      expect(rejected.body).toEqual(
        expect.objectContaining({
          code: DEVICE_APPLICATIONS_UNKNOWN_PACKAGE,
          unknownPackageIds: ['com.dramirez.yaguar'],
        }),
      );
    } finally {
      if (second) await second.close();
    }
  });

  it('compatibilidad con datos anteriores: synchronize solo CREA las dos tablas; los dispositivos quedan igual y sin inventario', async () => {
    const first = await startRevocationApp({ keepSchema: true });
    let second: RevocationApp | null = null;
    const schema = first.schema;

    try {
      const { admin, device, token } = await login(first);
      const before = await first.deviceRow(device.id);

      // El esquema tal como estaba antes de este cambio.
      await first.dataSource.query(
        `DROP TABLE "${schema}"."device_applications", "${schema}"."device_application_inventories"`,
      );

      await first.app.close();
      first.closeClients();

      const ddl: string[] = [];
      second = await startRevocationApp({
        schema,
        onQuery: (query) => {
          if (isSchemaChange(query)) ddl.push(query.trim());
        },
      });

      expect(ddl).toEqual([
        expect.stringMatching(
          new RegExp(
            `^CREATE TABLE "${schema}"\\."device_application_inventories"`,
          ),
        ),
        expect.stringMatching(
          new RegExp(`^CREATE TABLE "${schema}"\\."device_applications"`),
        ),
        expect.stringMatching(
          new RegExp(
            `^ALTER TABLE "${schema}"\\."device_application_inventories" ADD CONSTRAINT "FK_device_application_inventories_device"`,
          ),
        ),
        expect.stringMatching(
          new RegExp(
            `^ALTER TABLE "${schema}"\\."device_applications" ADD CONSTRAINT "FK_device_applications_inventory"`,
          ),
        ),
      ] as unknown[]);

      const restarted = second;
      expect(await restarted.deviceRow(device.id)).toEqual(before);
      expect((await get(restarted, admin.token, device.id)).status).toBe(
        'NEVER_REPORTED',
      );
      await put(restarted, token, PARTIAL).expect(200);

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
