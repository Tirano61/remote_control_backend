import { config as loadEnv } from 'dotenv';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { Device } from '../src/devices/entities/device.entity';
import {
  REMOTE_SESSION_DEVICE_HISTORY_INDEX,
  REMOTE_SESSION_STATUS_HISTORY_INDEX,
  REMOTE_SESSION_TECHNICIAN_HISTORY_INDEX,
  RemoteSession,
} from '../src/remote-sessions/entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../src/remote-sessions/enums/remote-session-ended-by.enum';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN } from '../src/remote-sessions/history/remote-session-history.errors';
import {
  RemoteSessionHistoryService,
  resolveHistoryCriteria,
} from '../src/remote-sessions/history/remote-session-history.service';
import { RemoteSessionsService } from '../src/remote-sessions/remote-sessions.service';
import { SupportRequest } from '../src/support-requests/entities/support-request.entity';
import { SupportRequestStatus } from '../src/support-requests/enums/support-request-status.enum';
import {
  deferred,
  RevocationApp,
  startRevocationApp,
  Technician,
  waitFor,
} from './support/revocation-app';

/**
 * `GET /remote-sessions/history` contra PostgreSQL real.
 *
 * Modulos de produccion, HTTP real, User JWT y Device JWT reales (el banco de
 * `test/support/revocation-app.ts`), esquema temporal propio que se borra al
 * terminar. Lo que se demuestra aqui y no en `src/**`:
 *
 * - que PostgreSQL filtra, ordena y pagina (nada se recorta en memoria);
 * - que el alcance por rol se cumple de punta a punta, con tokens reales;
 * - que las fechas se comparan bien con la zona del proceso distinta de UTC
 *   (`test/db-global-setup.ts`);
 * - que pagina y total salen de la misma foto aunque se cierren sesiones a la
 *   vez;
 * - que con miles de filas los indices del historial son los que se usan.
 *
 * Cada prueba trabaja en su propia ventana de fechas (un ano distinto) o con
 * tecnicos y dispositivos propios, porque el esquema se comparte dentro del
 * fichero y un `admin` ve todas las filas.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

interface HistoryItem {
  id: string;
  supportRequestId: string;
  status: `${RemoteSessionStatus}`;
  createdAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  endedBy: `${RemoteSessionEndedBy}` | null;
  activeDurationSeconds: number | null;
  device: { id: string; publicId: string; name: string | null };
  technician: { id: string; name: string };
}

interface HistoryBody {
  items: HistoryItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

interface SeedSession {
  technicianId: string;
  deviceId: string;
  createdAt: Date;
  status?: RemoteSessionStatus;
  connectedAt?: Date | null;
  endedAt?: Date | null;
  endedBy?: RemoteSessionEndedBy | null;
  id?: string;
}

/** `[inicio, fin)` de un ano entero, en UTC. */
const yearWindow = (year: number) => ({
  dateFrom: `${year}-01-01T00:00:00Z`,
  dateTo: `${year + 1}-01-01T00:00:00Z`,
});

const utc = (iso: string): Date => new Date(iso);

/** Instante `minutes` minutos despues del 1 de enero de `year`, en UTC. */
const minuteOf = (year: number, minutes: number): Date =>
  new Date(Date.UTC(year, 0, 1) + minutes * 60_000);

describe('GET /remote-sessions/history (PostgreSQL)', () => {
  let rc: RevocationApp;
  let admin: Technician;

  beforeAll(async () => {
    rc = await startRevocationApp();
    admin = await rc.seedTechnician([ValidRoles.admin]);
  });

  afterAll(async () => {
    await rc?.close();
  });

  // ---------------------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------------------

  /** Peticion enviada en el acto (supertest es perezoso hasta el `then`). */
  const get = (
    token: string | null,
    query: Record<string, string | number> = {},
  ): Promise<request.Response> => {
    const pending = request(rc.http)
      .get('/remote-sessions/history')
      .query(query);

    if (token) pending.set('Authorization', `Bearer ${token}`);

    return pending.then((response) => response);
  };

  const history = async (
    who: Technician,
    query: Record<string, string | number> = {},
  ): Promise<HistoryBody> => {
    const response = await get(who.token, query);

    expect(response.status).toBe(200);

    return response.body as HistoryBody;
  };

  const ids = (body: HistoryBody): string[] =>
    body.items.map((item) => item.id);

  const seedDevices = async (count: number): Promise<Device[]> => {
    const devices = Array.from({ length: count }, () =>
      rc.dataSource.getRepository(Device).create({
        id: randomUUID(),
        publicId: randomUUID(),
        name: 'Tablet historial',
        // Campos fuera del contrato del historial: no deben aparecer.
        manufacturer: 'Samsung',
        model: 'SM-X210',
        isActive: true,
      }),
    );

    await rc.dataSource.getRepository(Device).insert(devices);

    return devices;
  };

  /**
   * Inserta sesiones con sus solicitudes, en lotes, con fechas elegidas.
   *
   * Las solicitudes de las sesiones cerradas quedan `COMPLETED` y las de las
   * vivas `ACCEPTED`, como las deja el flujo real. Devuelve los ids en el
   * mismo orden.
   */
  const seedSessions = async (
    rows: SeedSession[],
  ): Promise<RemoteSession[]> => {
    const sessions: RemoteSession[] = [];

    for (let start = 0; start < rows.length; start += 1_000) {
      const batch = rows.slice(start, start + 1_000);
      const requests = batch.map((row) => {
        const live =
          (row.status ?? RemoteSessionStatus.CLOSED) !==
          RemoteSessionStatus.CLOSED;

        return rc.dataSource.getRepository(SupportRequest).create({
          id: randomUUID(),
          deviceId: row.deviceId,
          technicianId: row.technicianId,
          status: live
            ? SupportRequestStatus.ACCEPTED
            : SupportRequestStatus.COMPLETED,
          createdAt: row.createdAt,
          assignedAt: row.createdAt,
          respondedAt: row.createdAt,
          closedAt: live ? null : (row.endedAt ?? row.createdAt),
        });
      });

      await rc.dataSource.getRepository(SupportRequest).insert(requests);

      const created = batch.map((row, index) => {
        const status = row.status ?? RemoteSessionStatus.CLOSED;
        const closed = status === RemoteSessionStatus.CLOSED;

        return rc.dataSource.getRepository(RemoteSession).create({
          id: row.id ?? randomUUID(),
          supportRequestId: requests[index].id,
          deviceId: row.deviceId,
          technicianId: row.technicianId,
          status,
          createdAt: row.createdAt,
          connectedAt:
            row.connectedAt !== undefined
              ? row.connectedAt
              : status === RemoteSessionStatus.CONNECTING
                ? null
                : new Date(row.createdAt.getTime() + 10_000),
          endedAt: closed
            ? (row.endedAt ?? new Date(row.createdAt.getTime() + 70_000))
            : null,
          endedBy: closed
            ? (row.endedBy ?? RemoteSessionEndedBy.TECHNICIAN)
            : null,
        });
      });

      await rc.dataSource.getRepository(RemoteSession).insert(created);
      sessions.push(...created);
    }

    return sessions;
  };

  /** Una sesion CLOSED por minuto desde el 1 de enero de `year`. */
  const seedTimeline = (
    year: number,
    technician: Technician,
    devices: Device[],
    count: number,
  ): Promise<RemoteSession[]> =>
    seedSessions(
      Array.from({ length: count }, (_, minute) => ({
        technicianId: technician.user.id,
        deviceId: devices[minute % devices.length].id,
        createdAt: minuteOf(year, minute),
      })),
    );

  /** Ids esperados en orden del historial: createdAt DESC, id DESC. */
  const expectedOrder = (sessions: RemoteSession[]): string[] =>
    [...sessions]
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      )
      .map((session) => session.id);

  // ---------------------------------------------------------------------------
  // Resultados basicos
  // ---------------------------------------------------------------------------

  describe('resultados y orden', () => {
    it('historial vacio: 200 con items [] y total 0 (1)', async () => {
      const technician = await rc.seedTechnician();

      expect(await history(technician)).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      });
    });

    it('una sesion CLOSED, con su solicitud, su dispositivo y su tecnico (2, 28)', async () => {
      const technician = await rc.seedTechnician();
      const [device] = await seedDevices(1);
      const [session] = await seedSessions([
        {
          technicianId: technician.user.id,
          deviceId: device.id,
          createdAt: utc('2026-11-03T12:00:00.000Z'),
          connectedAt: utc('2026-11-03T12:00:30.000Z'),
          endedAt: utc('2026-11-03T12:42:10.500Z'),
          endedBy: RemoteSessionEndedBy.DEVICE,
        },
      ]);

      const body = await history(technician);

      expect(body).toEqual({
        items: [
          {
            id: session.id,
            supportRequestId: session.supportRequestId,
            status: 'CLOSED',
            createdAt: '2026-11-03T12:00:00.000Z',
            connectedAt: '2026-11-03T12:00:30.000Z',
            endedAt: '2026-11-03T12:42:10.500Z',
            endedBy: 'DEVICE',
            activeDurationSeconds: 2500,
            device: {
              id: device.id,
              publicId: device.publicId,
              name: 'Tablet historial',
              alias: null,
            },
            technician: {
              id: technician.user.id,
              name: technician.user.fullName,
            },
          },
        ],
        page: 1,
        limit: 20,
        total: 1,
        totalPages: 1,
      });

      // La solicitud relacionada existe de verdad y es la de esa sesion.
      const supportRequest = await rc.requestRow(session.supportRequestId);
      expect(supportRequest.deviceId).toBe(device.id);
    });

    it('varias sesiones CLOSED, de la mas reciente a la mas antigua (3, 4)', async () => {
      const technician = await rc.seedTechnician();
      const devices = await seedDevices(3);
      // Insertadas desordenadas a proposito.
      const sessions = await seedSessions(
        [5, 1, 4, 2, 3].map((day) => ({
          technicianId: technician.user.id,
          deviceId: devices[day % 3].id,
          createdAt: utc(`2026-10-0${day}T08:00:00.000Z`),
        })),
      );

      const body = await history(technician);

      expect(body.total).toBe(5);
      expect(ids(body)).toEqual(expectedOrder(sessions));
      expect(body.items.map((item) => item.createdAt)).toEqual([
        '2026-10-05T08:00:00.000Z',
        '2026-10-04T08:00:00.000Z',
        '2026-10-03T08:00:00.000Z',
        '2026-10-02T08:00:00.000Z',
        '2026-10-01T08:00:00.000Z',
      ]);
    });

    it('fechas iguales: desempate por id DESC, estable entre paginas (5)', async () => {
      const technician = await rc.seedTechnician();
      const devices = await seedDevices(7);
      const sameInstant = utc('2026-09-09T09:09:09.000Z');
      const sessions = await seedSessions(
        devices.map((device) => ({
          technicianId: technician.user.id,
          deviceId: device.id,
          createdAt: sameInstant,
        })),
      );

      const expected = expectedOrder(sessions);
      const pages: string[] = [];

      for (let page = 1; page <= 4; page++)
        pages.push(...ids(await history(technician, { page, limit: 2 })));

      // Recorrer de dos en dos devuelve las 7, cada una una sola vez, y en el
      // mismo orden que una sola pagina: el orden no depende de la pagina.
      expect(pages).toEqual(expected);
      expect(ids(await history(technician, { limit: 7 }))).toEqual(expected);
      expect(new Set(pages).size).toBe(7);
    });
  });

  // ---------------------------------------------------------------------------
  // Paginacion
  // ---------------------------------------------------------------------------

  describe('paginacion', () => {
    let technician: Technician;
    let order: string[];

    beforeAll(async () => {
      technician = await rc.seedTechnician();
      const devices = await seedDevices(4);
      order = expectedOrder(await seedTimeline(2027, technician, devices, 45));
    });

    it('paginas completas consecutivas, sin huecos ni repeticiones (6)', async () => {
      const first = await history(technician, { page: 1, limit: 20 });
      const second = await history(technician, { page: 2, limit: 20 });

      expect(first).toMatchObject({
        page: 1,
        limit: 20,
        total: 45,
        totalPages: 3,
      });
      expect(ids(first)).toEqual(order.slice(0, 20));
      expect(ids(second)).toEqual(order.slice(20, 40));
    });

    it('ultima pagina parcial (7)', async () => {
      const last = await history(technician, { page: 3, limit: 20 });

      expect(last).toMatchObject({ page: 3, total: 45, totalPages: 3 });
      expect(ids(last)).toEqual(order.slice(40));
    });

    it('pagina fuera de rango: 200, items [] y el total real (8)', async () => {
      expect(await history(technician, { page: 4, limit: 20 })).toEqual({
        items: [],
        page: 4,
        limit: 20,
        total: 45,
        totalPages: 3,
      });
      expect(
        (await history(technician, { page: 10_000, limit: 100 })).items,
      ).toEqual([]);
    });

    it('limite maximo 100; 101 es 400 (9)', async () => {
      const all = await history(technician, { limit: 100 });

      expect(all).toMatchObject({ limit: 100, total: 45, totalPages: 1 });
      expect(ids(all)).toEqual(order);

      const over = await get(technician.token, { limit: 101 });
      expect(over.status).toBe(400);
    });

    it.each([
      ['0', { limit: 0 }],
      ['negativo', { limit: -1 }],
      ['decimal', { limit: '1.5' }],
      ['texto', { limit: 'todos' }],
      ['page 0', { page: 0 }],
      ['page > 10000', { page: 10_001 }],
    ])('limite o pagina invalidos (%s): 400 (10)', async (_, query) => {
      const response = await get(technician.token, query);

      expect(response.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Filtros
  // ---------------------------------------------------------------------------

  describe('filtros', () => {
    const YEAR = 2028;
    let tecnicoA: Technician;
    let tecnicoB: Technician;
    let deviceX: Device;
    let deviceY: Device;
    let sessions: Record<string, RemoteSession>;

    beforeAll(async () => {
      tecnicoA = await rc.seedTechnician();
      tecnicoB = await rc.seedTechnician();
      [deviceX, deviceY] = await seedDevices(2);

      const rows: Array<[string, SeedSession]> = [
        [
          'a-x-jan',
          {
            technicianId: tecnicoA.user.id,
            deviceId: deviceX.id,
            createdAt: utc(`${YEAR}-01-10T10:00:00.000Z`),
          },
        ],
        [
          'a-y-feb',
          {
            technicianId: tecnicoA.user.id,
            deviceId: deviceY.id,
            createdAt: utc(`${YEAR}-02-10T10:00:00.000Z`),
          },
        ],
        [
          'a-x-mar',
          {
            technicianId: tecnicoA.user.id,
            deviceId: deviceX.id,
            createdAt: utc(`${YEAR}-03-10T10:00:00.000Z`),
          },
        ],
        [
          'b-x-feb',
          {
            technicianId: tecnicoB.user.id,
            deviceId: deviceX.id,
            createdAt: utc(`${YEAR}-02-15T10:00:00.000Z`),
          },
        ],
        [
          'b-y-mar',
          {
            technicianId: tecnicoB.user.id,
            deviceId: deviceY.id,
            createdAt: utc(`${YEAR}-03-15T10:00:00.000Z`),
          },
        ],
        // Sesion viva de B en X: no aparece en el historial por defecto.
        [
          'b-x-active',
          {
            technicianId: tecnicoB.user.id,
            deviceId: deviceX.id,
            createdAt: utc(`${YEAR}-04-01T10:00:00.000Z`),
            status: RemoteSessionStatus.ACTIVE,
          },
        ],
        // Sesion viva de A en Y, todavia CONNECTING.
        [
          'a-y-connecting',
          {
            technicianId: tecnicoA.user.id,
            deviceId: deviceY.id,
            createdAt: utc(`${YEAR}-04-02T10:00:00.000Z`),
            status: RemoteSessionStatus.CONNECTING,
          },
        ],
      ];

      const seeded = await seedSessions(rows.map(([, row]) => row));
      sessions = Object.fromEntries(rows.map(([key], i) => [key, seeded[i]]));
    });

    const window = yearWindow(YEAR);
    const idsOf = (...keys: string[]) => keys.map((key) => sessions[key].id);

    it('por dispositivo (11)', async () => {
      const body = await history(admin, { ...window, deviceId: deviceX.id });

      expect(ids(body)).toEqual(idsOf('a-x-mar', 'b-x-feb', 'a-x-jan'));
    });

    it('por tecnico, como admin (12)', async () => {
      const body = await history(admin, {
        ...window,
        technicianId: tecnicoB.user.id,
      });

      expect(ids(body)).toEqual(idsOf('b-y-mar', 'b-x-feb'));
    });

    it('por estado: ACTIVE y CONNECTING solo si se piden, y nunca mezclados (13, 25, 26)', async () => {
      const closed = await history(admin, window);
      const active = await history(admin, { ...window, status: 'ACTIVE' });
      const connecting = await history(admin, {
        ...window,
        status: 'CONNECTING',
      });

      expect(ids(closed)).toEqual(
        idsOf('b-y-mar', 'a-x-mar', 'b-x-feb', 'a-y-feb', 'a-x-jan'),
      );
      expect(closed.items.every((item) => item.status === 'CLOSED')).toBe(true);

      expect(ids(active)).toEqual(idsOf('b-x-active'));
      expect(active.items[0]).toMatchObject({
        status: 'ACTIVE',
        endedAt: null,
        endedBy: null,
        activeDurationSeconds: null,
      });
      expect(active.items[0].connectedAt).not.toBeNull();

      expect(ids(connecting)).toEqual(idsOf('a-y-connecting'));
      expect(connecting.items[0]).toMatchObject({
        status: 'CONNECTING',
        connectedAt: null,
        endedAt: null,
        endedBy: null,
        activeDurationSeconds: null,
      });
    });

    it('dateFrom es inclusivo, tambien expresado en otra zona horaria (14)', async () => {
      // 2028-02-10T10:00:00Z es exactamente el createdAt de 'a-y-feb'.
      const utcBody = await history(admin, {
        dateFrom: `${YEAR}-02-10T10:00:00Z`,
        dateTo: window.dateTo,
      });
      const offsetBody = await history(admin, {
        dateFrom: `${YEAR}-02-10T07:00:00-03:00`,
        dateTo: window.dateTo,
      });
      const justAfter = await history(admin, {
        dateFrom: `${YEAR}-02-10T10:00:00.001Z`,
        dateTo: window.dateTo,
      });

      const expected = idsOf('b-y-mar', 'a-x-mar', 'b-x-feb', 'a-y-feb');
      expect(ids(utcBody)).toEqual(expected);
      expect(ids(offsetBody)).toEqual(expected);
      expect(ids(justAfter)).toEqual(expected.slice(0, 3));
    });

    it('dateTo es exclusivo (15)', async () => {
      const exclusive = await history(admin, {
        dateFrom: window.dateFrom,
        dateTo: `${YEAR}-02-15T10:00:00Z`,
      });
      const justAfter = await history(admin, {
        dateFrom: window.dateFrom,
        dateTo: `${YEAR}-02-15T10:00:00.001Z`,
      });

      expect(ids(exclusive)).toEqual(idsOf('a-y-feb', 'a-x-jan'));
      expect(ids(justAfter)).toEqual(idsOf('b-x-feb', 'a-y-feb', 'a-x-jan'));
    });

    it('rango invertido o vacio: 400', async () => {
      for (const query of [
        {
          dateFrom: `${YEAR}-03-01T00:00:00Z`,
          dateTo: `${YEAR}-02-01T00:00:00Z`,
        },
        {
          dateFrom: `${YEAR}-03-01T00:00:00Z`,
          dateTo: `${YEAR}-03-01T00:00:00Z`,
        },
      ])
        expect((await get(admin.token, query)).status).toBe(400);
    });

    it('fechas sin zona horaria: 400', async () => {
      const response = await get(admin.token, {
        dateFrom: `${YEAR}-02-01T00:00:00`,
      });

      expect(response.status).toBe(400);
    });

    it('combinacion: tecnico + dispositivo + estado + rango (16)', async () => {
      const body = await history(admin, {
        technicianId: tecnicoA.user.id,
        deviceId: deviceX.id,
        status: 'CLOSED',
        dateFrom: `${YEAR}-02-01T00:00:00Z`,
        dateTo: `${YEAR}-04-01T00:00:00Z`,
      });

      expect(body).toMatchObject({ total: 1, totalPages: 1 });
      expect(ids(body)).toEqual(idsOf('a-x-mar'));
    });

    it('combinacion paginada: el total es el de los filtros, no el de la pagina', async () => {
      const body = await history(admin, { ...window, limit: 2, page: 2 });

      expect(body).toMatchObject({ total: 5, totalPages: 3, page: 2 });
      expect(ids(body)).toEqual(idsOf('b-x-feb', 'a-y-feb'));
    });

    // -------------------------------------------------------------------------
    // Autorizacion
    // -------------------------------------------------------------------------

    it('el tecnico ve solo sus sesiones (17)', async () => {
      const body = await history(tecnicoA, window);

      expect(ids(body)).toEqual(idsOf('a-x-mar', 'a-y-feb', 'a-x-jan'));
      expect(
        body.items.every((item) => item.technician.id === tecnicoA.user.id),
      ).toBe(true);

      // Mandar su propio id es lo mismo que no mandarlo.
      expect(
        ids(
          await history(tecnicoA, {
            ...window,
            technicianId: tecnicoA.user.id,
          }),
        ),
      ).toEqual(ids(body));
    });

    it('el tecnico no puede pedir otro tecnico: 403 con codigo, exista o no (18)', async () => {
      for (const technicianId of [
        tecnicoB.user.id,
        admin.user.id,
        randomUUID(),
      ]) {
        const response = await get(tecnicoA.token, { ...window, technicianId });

        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({
          statusCode: 403,
          code: REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN,
        });
        expect(JSON.stringify(response.body)).not.toContain(
          sessions['b-x-feb'].id,
        );
      }
    });

    it('el tecnico no puede ampliar su alcance con estado, fechas ni paginas', async () => {
      for (const status of ['CLOSED', 'ACTIVE', 'CONNECTING']) {
        const body = await history(tecnicoA, { status, limit: 100 });

        expect(
          body.items.every((item) => item.technician.id === tecnicoA.user.id),
        ).toBe(true);
      }

      // Ventana enorme: sigue limitado a lo suyo.
      const wide = await history(tecnicoA, {
        dateFrom: '1970-01-01T00:00:00Z',
        dateTo: '9999-01-01T00:00:00Z',
        limit: 100,
      });
      expect(
        wide.items.every((item) => item.technician.id === tecnicoA.user.id),
      ).toBe(true);
    });

    it('dispositivo de una sesion de otro tecnico: el tecnico no obtiene nada (21)', async () => {
      // deviceY tiene sesiones de A y de B: A solo ve las suyas.
      const shared = await history(tecnicoA, {
        ...window,
        deviceId: deviceY.id,
      });
      expect(ids(shared)).toEqual(idsOf('a-y-feb'));

      // Un dispositivo atendido SOLO por B: A recibe un historial vacio, no
      // un 403 que confirme nada sobre ese dispositivo.
      const [onlyB] = await seedDevices(1);
      await seedSessions([
        {
          technicianId: tecnicoB.user.id,
          deviceId: onlyB.id,
          // Fuera de la ventana de este bloque: no altera sus totales.
          createdAt: utc('2035-05-01T10:00:00.000Z'),
        },
      ]);

      expect(await history(tecnicoA, { deviceId: onlyB.id })).toMatchObject({
        items: [],
        total: 0,
      });
      expect((await history(admin, { deviceId: onlyB.id })).total).toBe(1);
    });

    it('el admin ve las de todos los tecnicos (19)', async () => {
      const body = await history(admin, { ...window, limit: 100 });
      const technicians = new Set(body.items.map((item) => item.technician.id));

      expect(technicians).toEqual(
        new Set([tecnicoA.user.id, tecnicoB.user.id]),
      );

      // Sin ningun filtro: todas las CLOSED del esquema, contadas aparte.
      const [{ count }] = await rc.dataSource.query<Array<{ count: string }>>(
        `SELECT count(*)::text AS count FROM "${rc.schema}"."remote_sessions" WHERE status = 'CLOSED'`,
      );
      expect((await history(admin)).total).toBe(Number(count));
    });

    it('un admin que ademas es tecnico tambien ve a los demas', async () => {
      const both = await rc.seedTechnician([
        ValidRoles.admin,
        ValidRoles.tecnico,
      ]);

      expect((await history(both, window)).total).toBe(5);
    });

    it('sin permisos: 401 sin token o con Device JWT, 403 con rol user o sales (20)', async () => {
      expect((await get(null)).status).toBe(401);
      expect((await get('token-invalido')).status).toBe(401);

      const enrolled = await rc.enrollDevice();
      expect((await get(enrolled.token)).status).toBe(401);

      for (const roles of [[ValidRoles.user], [ValidRoles.sales]]) {
        const someone = await rc.seedTechnician(roles);
        const response = await get(someone.token);

        expect(response.status).toBe(403);
        // Es el 403 de `@Auth()`, no el del alcance.
        expect(response.body).not.toHaveProperty('code');
      }
    });

    it('un tecnico desactivado deja de poder consultar (401)', async () => {
      const gone = await rc.seedTechnician();
      expect((await get(gone.token)).status).toBe(200);

      await rc.dataSource
        .getRepository(User)
        .update({ id: gone.user.id }, { isActive: false });

      expect((await get(gone.token)).status).toBe(401);
    });
  });

  // ---------------------------------------------------------------------------
  // Cierres reales, duracion y datos sensibles
  // ---------------------------------------------------------------------------

  describe('cierres reales y contenido', () => {
    it('cierre TECHNICIAN, DEVICE y SYSTEM por el flujo real (22, 23, 24, 28)', async () => {
      const technician = await rc.seedTechnician();
      const service = rc.app.get(RemoteSessionsService);
      const closedBy: Record<string, RemoteSessionEndedBy> = {};

      for (const endedBy of [
        RemoteSessionEndedBy.TECHNICIAN,
        RemoteSessionEndedBy.DEVICE,
        RemoteSessionEndedBy.SYSTEM,
      ]) {
        const enrolled = await rc.enrollDevice();
        const tablet = rc.connectDevice(enrolled.token);
        expect(await tablet.outcome).toEqual({ connected: true });
        await waitFor(
          () => tablet.received('device:connected').length > 0,
          'device:connected',
        );

        const supportRequest = await rc.seedAcceptedRequest(
          enrolled.device.id,
          technician.user.id,
        );
        const sessionId = await rc.createSession(technician, supportRequest.id);

        await request(rc.http)
          .post(`/remote-sessions/${sessionId}/activate`)
          .set('Authorization', `Bearer ${technician.token}`)
          .expect(200);

        if (endedBy === RemoteSessionEndedBy.TECHNICIAN)
          await request(rc.http)
            .post(`/remote-sessions/${sessionId}/close`)
            .set('Authorization', `Bearer ${technician.token}`)
            .expect(200);
        else if (endedBy === RemoteSessionEndedBy.DEVICE)
          await request(rc.http)
            .post(`/device/remote-sessions/${sessionId}/close`)
            .set('Authorization', `Bearer ${enrolled.token}`)
            .expect(200);
        else
          expect(
            await service.closeBySystem(sessionId, () => true),
          ).not.toBeNull();

        closedBy[sessionId] = endedBy;
        expect((await rc.requestRow(supportRequest.id)).status).toBe(
          SupportRequestStatus.COMPLETED,
        );
        tablet.client.close();
      }

      const body = await history(technician);

      expect(body.total).toBe(3);
      for (const item of body.items) {
        expect(item.endedBy).toBe(closedBy[item.id]);
        expect(item.status).toBe('CLOSED');
        expect(item.connectedAt).not.toBeNull();
        expect(item.endedAt).not.toBeNull();
        // Activada y cerrada en el acto: una duracion real, pequena.
        expect(item.activeDurationSeconds).toBeGreaterThanOrEqual(0);
        expect(item.activeDurationSeconds).toBeLessThan(30);

        const row = await rc.sessionRow(item.id);
        expect(item.supportRequestId).toBe(row.supportRequestId);
      }

      // El filtro por estado no confunde quien cerro: las tres son CLOSED.
      expect((await history(technician, { status: 'ACTIVE' })).total).toBe(0);
    });

    it('duracion: tiempo ACTIVE real; null si nunca llego a ACTIVE (27)', async () => {
      const technician = await rc.seedTechnician();
      const [device] = await seedDevices(1);
      const [measured, neverActive] = await seedSessions([
        {
          technicianId: technician.user.id,
          deviceId: device.id,
          createdAt: utc('2029-06-01T10:00:00.000Z'),
          // 90 s en CONNECTING que NO cuentan.
          connectedAt: utc('2029-06-01T10:01:30.000Z'),
          endedAt: utc('2029-06-01T11:01:30.999Z'),
          endedBy: RemoteSessionEndedBy.TECHNICIAN,
        },
        {
          technicianId: technician.user.id,
          deviceId: device.id,
          createdAt: utc('2029-06-02T10:00:00.000Z'),
          connectedAt: null,
          endedAt: utc('2029-06-02T10:02:00.000Z'),
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);

      const body = await history(technician);
      const byId = new Map(body.items.map((item) => [item.id, item]));

      expect(byId.get(measured.id)?.activeDurationSeconds).toBe(3600);
      expect(byId.get(neverActive.id)).toMatchObject({
        connectedAt: null,
        endedBy: 'SYSTEM',
        activeDurationSeconds: null,
      });
    });

    it('sin datos sensibles: ni hash, ni email, ni roles, ni tokens, ni credenciales (29)', async () => {
      const technician = await rc.seedTechnician();
      const enrolled = await rc.enrollDevice();
      await seedSessions([
        {
          technicianId: technician.user.id,
          deviceId: enrolled.device.id,
          createdAt: utc('2029-07-01T10:00:00.000Z'),
        },
      ]);

      for (const who of [technician, admin]) {
        const response = await get(who.token, {
          deviceId: enrolled.device.id,
        });
        const json = JSON.stringify(response.body);
        const body = response.body as HistoryBody;

        expect(response.status).toBe(200);
        expect(body.items).toHaveLength(1);
        expect(Object.keys(body).sort()).toEqual(
          ['items', 'limit', 'page', 'total', 'totalPages'].sort(),
        );
        expect(Object.keys(body.items[0]).sort()).toEqual(
          [
            'activeDurationSeconds',
            'connectedAt',
            'createdAt',
            'device',
            'endedAt',
            'endedBy',
            'id',
            'status',
            'supportRequestId',
            'technician',
          ].sort(),
        );
        expect(Object.keys(body.items[0].device).sort()).toEqual([
          'alias',
          'id',
          'name',
          'publicId',
        ]);
        expect(Object.keys(body.items[0].technician).sort()).toEqual([
          'id',
          'name',
        ]);

        for (const secret of [
          technician.token,
          admin.token,
          enrolled.token,
          enrolled.deviceSecret,
          enrolled.credentialId,
          technician.user.email,
          'not-a-credential',
          'password',
          'tokenVersion',
          'roles',
          'secret',
          'Hash',
        ])
          expect(json).not.toContain(secret);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Concurrencia con cierres
  // ---------------------------------------------------------------------------

  describe('concurrencia con el cierre de sesiones (30)', () => {
    it('un cierre confirmado entre la pagina y el total no los descuadra', async () => {
      const YEAR = 2040;
      const technician = await rc.seedTechnician();
      const [device] = await seedDevices(1);
      const [live] = await seedSessions([
        {
          technicianId: technician.user.id,
          deviceId: device.id,
          createdAt: minuteOf(YEAR, 0),
          status: RemoteSessionStatus.ACTIVE,
        },
      ]);

      // Se retiene el conteo justo despues de leer la pagina.
      const historyService = rc.app.get(RemoteSessionHistoryService);
      const internals = historyService as unknown as {
        countQuery: (...args: unknown[]) => Promise<number>;
      };
      const original = internals.countQuery;
      const reached = deferred();
      const release = deferred();

      internals.countQuery = async function (
        this: unknown,
        ...args: unknown[]
      ) {
        reached.resolve();
        await release.promise;
        return original.apply(this, args) as Promise<number>;
      };

      try {
        const pending = history(admin, {
          ...yearWindow(YEAR),
          status: 'ACTIVE',
        });

        await reached.promise;

        // El cierre no espera a la consulta (no bloquea filas) y confirma.
        await request(rc.http)
          .post(`/remote-sessions/${live.id}/close`)
          .set('Authorization', `Bearer ${technician.token}`)
          .expect(200);
        expect((await rc.sessionRow(live.id)).status).toBe(
          RemoteSessionStatus.CLOSED,
        );

        release.resolve();
        const body = await pending;

        // Misma foto: la pagina la vio ACTIVE y el total tambien. En READ
        // COMMITTED el total habria sido 0 con una fila en `items`.
        expect(ids(body)).toEqual([live.id]);
        expect(body.total).toBe(1);
        expect(body.items[0].status).toBe('ACTIVE');
      } finally {
        internals.countQuery = original;
        release.resolve();
      }

      // Despues, la consulta ve el cierre completo.
      const after = await history(admin, yearWindow(YEAR));
      expect(after.total).toBe(1);
      expect(after.items[0]).toMatchObject({
        id: live.id,
        status: 'CLOSED',
        endedBy: 'TECHNICIAN',
      });
      expect(after.items[0].endedAt).not.toBeNull();
    });

    it('rafaga: 20 cierres simultaneos con 40 consultas, siempre coherentes', async () => {
      const YEAR = 2041;
      const COUNT = 20;
      const technicians = await Promise.all(
        Array.from({ length: COUNT }, () => rc.seedTechnician()),
      );
      const devices = await seedDevices(COUNT);
      const live = await seedSessions(
        technicians.map((technician, i) => ({
          technicianId: technician.user.id,
          deviceId: devices[i].id,
          createdAt: minuteOf(YEAR, i),
          status: RemoteSessionStatus.ACTIVE,
        })),
      );

      const service = rc.app.get(RemoteSessionsService);
      const window = { ...yearWindow(YEAR), limit: 100 };

      const closes = live.map((session, i) =>
        i % 2 === 0
          ? request(rc.http)
              .post(`/remote-sessions/${session.id}/close`)
              .set('Authorization', `Bearer ${technicians[i].token}`)
              .then((response) => expect(response.status).toBe(200))
          : service.closeBySystem(session.id, () => true),
      );
      const reads = Array.from({ length: 40 }, (_, i) =>
        history(admin, { ...window, status: i % 2 ? 'ACTIVE' : 'CLOSED' }),
      );

      const [, bodies] = await Promise.all([
        Promise.all(closes),
        Promise.all(reads),
      ]);

      for (const body of bodies) {
        // Pagina y total de la misma foto.
        expect(body.items).toHaveLength(body.total);

        for (const item of body.items)
          if (item.status === 'CLOSED') {
            // Nunca una fila a medio cerrar.
            expect(item.endedAt).not.toBeNull();
            expect(item.endedBy).not.toBeNull();
          } else {
            expect(item.status).toBe('ACTIVE');
            expect(item.endedAt).toBeNull();
            expect(item.endedBy).toBeNull();
          }
      }

      expect(
        (await history(admin, { ...window, status: 'ACTIVE' })).total,
      ).toBe(0);

      const closed = await history(admin, window);
      expect(closed.total).toBe(COUNT);
      expect(
        closed.items.filter((item) => item.endedBy === 'TECHNICIAN'),
      ).toHaveLength(COUNT / 2);
      expect(
        closed.items.filter((item) => item.endedBy === 'SYSTEM'),
      ).toHaveLength(COUNT / 2);
    });
  });

  // ---------------------------------------------------------------------------
  // Volumen e indices
  // ---------------------------------------------------------------------------

  describe('miles de sesiones', () => {
    const YEAR = 2050;
    let heavy: Technician;
    let other: Technician;
    let sparse: Technician;
    let devices: Device[];
    let heavyOrder: string[];

    beforeAll(async () => {
      heavy = await rc.seedTechnician();
      other = await rc.seedTechnician();
      devices = await seedDevices(50);

      heavyOrder = expectedOrder(
        await seedTimeline(YEAR, heavy, devices, 4_000),
      );
      await seedTimeline(YEAR, other, devices, 3_000);
      // Un tecnico con pocas sesiones (una por hora) intercaladas entre las de
      // los otros dos: el caso habitual cuando hay muchos tecnicos.
      sparse = await rc.seedTechnician();
      await seedSessions(
        Array.from({ length: 60 }, (_, i) => ({
          technicianId: sparse.user.id,
          deviceId: devices[i % devices.length].id,
          createdAt: new Date(minuteOf(YEAR, i * 60).getTime() + 30_000),
        })),
      );
      // Algunas vivas repartidas (un dispositivo y un tecnico cada una).
      const liveTechnicians = await Promise.all(
        Array.from({ length: 10 }, () => rc.seedTechnician()),
      );
      const liveDevices = await seedDevices(10);
      await seedSessions(
        liveTechnicians.map((technician, i) => ({
          technicianId: technician.user.id,
          deviceId: liveDevices[i].id,
          createdAt: minuteOf(YEAR, 10_000 + i),
          status: RemoteSessionStatus.ACTIVE,
        })),
      );

      await rc.dataSource.query(`ANALYZE "${rc.schema}"."remote_sessions"`);
    }, 120_000);

    it('pagina correctamente sobre 4000 sesiones de un tecnico', async () => {
      const first = await history(heavy, { limit: 100 });
      const middle = await history(heavy, { limit: 100, page: 21 });
      const last = await history(heavy, { limit: 100, page: 40 });

      expect(first).toMatchObject({ total: 4_000, totalPages: 40 });
      expect(ids(first)).toEqual(heavyOrder.slice(0, 100));
      expect(ids(middle)).toEqual(heavyOrder.slice(2_000, 2_100));
      expect(ids(last)).toEqual(heavyOrder.slice(3_900));
      expect((await history(heavy, { page: 41, limit: 100 })).items).toEqual(
        [],
      );
    });

    it('filtros combinados sobre volumen: dispositivo + rango', async () => {
      const device = devices[7];
      const dateFrom = minuteOf(YEAR, 1_000);
      const dateTo = minuteOf(YEAR, 2_000);
      const body = await history(admin, {
        deviceId: device.id,
        dateFrom: dateFrom.toISOString(),
        dateTo: dateTo.toISOString(),
        limit: 100,
      });

      // Una sesion por minuto y por tecnico, repartidas en 50 dispositivos:
      // en 1000 minutos, 20 por tecnico en este dispositivo.
      expect(body.total).toBe(40);
      for (const item of body.items) {
        expect(item.device.id).toBe(device.id);
        const createdAt = new Date(item.createdAt).getTime();
        expect(createdAt).toBeGreaterThanOrEqual(dateFrom.getTime());
        expect(createdAt).toBeLessThan(dateTo.getTime());
      }
    });

    it('crea los indices compuestos del historial con la columna del orden', async () => {
      const rows = await rc.dataSource.query<
        Array<{ indexname: string; indexdef: string }>
      >(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = $1 AND tablename = 'remote_sessions'`,
        [rc.schema],
      );
      const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));

      expect(byName.get(REMOTE_SESSION_TECHNICIAN_HISTORY_INDEX)).toContain(
        '("technicianId", "createdAt", id)',
      );
      expect(byName.get(REMOTE_SESSION_DEVICE_HISTORY_INDEX)).toContain(
        '("deviceId", "createdAt", id)',
      );
      expect(byName.get(REMOTE_SESSION_STATUS_HISTORY_INDEX)).toContain(
        '(status, "createdAt", id)',
      );

      // Los antiguos de una sola columna ya no existen: son prefijo de estos.
      const singleColumn = rows.filter((row) =>
        /\((("technicianId")|("deviceId")|status)\)$/.test(row.indexdef),
      );
      expect(singleColumn).toEqual([]);
    });

    /** Plan de la consulta de la pagina tal como la genera el servicio. */
    const planOf = async (
      user: Technician,
      query: Record<string, string | number>,
    ): Promise<string> => {
      const historyService = rc.app.get(RemoteSessionHistoryService);
      const internals = historyService as unknown as {
        pageQuery: (
          manager: unknown,
          criteria: unknown,
        ) => { getQueryAndParameters(): [string, unknown[]] };
      };
      const [sql, parameters] = internals
        .pageQuery(
          rc.dataSource.manager,
          resolveHistoryCriteria(query, user.user),
        )
        .getQueryAndParameters();
      const plan = await rc.dataSource.query<Array<{ 'QUERY PLAN': string }>>(
        `EXPLAIN ${sql}`,
        parameters,
      );

      return plan.map((row) => row['QUERY PLAN']).join('\n');
    };

    it('usa los indices del historial y no ordena en memoria', async () => {
      const technicianPlan = await planOf(sparse, {});
      const heavyPlan = await planOf(heavy, {});
      const adminPlan = await planOf(admin, {});
      const devicePlan = await planOf(admin, { deviceId: devices[3].id });

      expect(technicianPlan).toContain(REMOTE_SESSION_TECHNICIAN_HISTORY_INDEX);
      expect(adminPlan).toContain(REMOTE_SESSION_STATUS_HISTORY_INDEX);
      expect(devicePlan).toContain(REMOTE_SESSION_DEVICE_HISTORY_INDEX);

      // Un tecnico con mas de la mitad de todas las filas: PostgreSQL puede
      // preferir recorrer el indice por estado y filtrar por tecnico, segun la
      // muestra de ANALYZE. Los dos planes valen; lo que no puede pasar es que
      // ordene en memoria o recorra la tabla entera.
      expect(heavyPlan).toMatch(
        new RegExp(
          `${REMOTE_SESSION_TECHNICIAN_HISTORY_INDEX}|${REMOTE_SESSION_STATUS_HISTORY_INDEX}`,
        ),
      );

      for (const plan of [technicianPlan, heavyPlan, adminPlan, devicePlan]) {
        expect(plan).toContain('Backward');
        expect(plan).not.toMatch(/\bSort\b/);
        expect(plan).not.toContain('Seq Scan on remote_sessions');
      }
    });
  });
});
