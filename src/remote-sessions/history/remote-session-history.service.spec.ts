import { BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import { Device } from '../../devices/entities/device.entity';
import { QueryRemoteSessionHistoryDto } from '../dto/query-remote-session-history.dto';
import {
  activeDurationSeconds,
  RemoteSessionHistoryItemDto,
} from '../dto/remote-session-history-response.dto';
import { RemoteSession } from '../entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../enums/remote-session-ended-by.enum';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';
import {
  REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN,
  RemoteSessionHistoryTechnicianForbiddenException,
} from './remote-session-history.errors';
import {
  RemoteSessionHistoryService,
  resolveHistoryCriteria,
  resolveHistoryTechnicianScope,
} from './remote-session-history.service';

/**
 * Logica del historial sin base de datos: alcance por rol, valores por
 * defecto, duracion, forma de la respuesta y el SQL que se le pide a TypeORM.
 *
 * Que PostgreSQL filtre, ordene y pagine de verdad lo demuestra
 * `test/remote-session-history.db-spec.ts`.
 */

const buildUser = (roles: ValidRoles[]): User =>
  ({
    id: randomUUID(),
    email: 'ana@acme.com',
    password: 'hash-que-nunca-debe-salir',
    fullName: 'Ana Tecnica',
    isActive: true,
    roles,
    tokenVersion: 7,
    created_at: new Date(),
    updated_at: new Date(),
  }) as User;

const technician = buildUser([ValidRoles.tecnico]);
const admin = buildUser([ValidRoles.admin]);
const adminAndTechnician = buildUser([ValidRoles.admin, ValidRoles.tecnico]);

const at = (iso: string): Date => new Date(iso);

const device: Device = {
  id: randomUUID(),
  publicId: '384-729-142',
  name: 'Tablet Tolva 01',
  alias: null,
  manufacturer: 'Samsung',
  model: 'SM-X210',
  androidVersion: '14',
  appVersion: '1.0.0',
  isActive: true,
  lastConnectedAt: null,
  lastDisconnectedAt: null,
  diagnosticsAppVersion: null,
  diagnosticsAppBuildNumber: null,
  diagnosticsBatteryLevel: null,
  diagnosticsIsCharging: null,
  diagnosticsReportedAt: null,
  deletedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const buildSession = (overrides: Partial<RemoteSession> = {}): RemoteSession =>
  ({
    id: randomUUID(),
    supportRequestId: randomUUID(),
    deviceId: device.id,
    technicianId: technician.id,
    status: RemoteSessionStatus.CLOSED,
    createdAt: at('2026-12-01T10:00:00.000Z'),
    connectedAt: at('2026-12-01T10:00:20.000Z'),
    endedAt: at('2026-12-01T10:15:45.900Z'),
    endedBy: RemoteSessionEndedBy.TECHNICIAN,
    device,
    technician,
    supportRequest: undefined,
    ...overrides,
  }) as unknown as RemoteSession;

describe('resolveHistoryTechnicianScope', () => {
  it('tecnico sin filtro: su propio id', () => {
    expect(resolveHistoryTechnicianScope(technician, undefined)).toBe(
      technician.id,
    );
  });

  it('tecnico que pide su propio id: permitido', () => {
    expect(resolveHistoryTechnicianScope(technician, technician.id)).toBe(
      technician.id,
    );
  });

  it('tecnico que pide otro tecnico: 403 con codigo estable', () => {
    const attempt = () =>
      resolveHistoryTechnicianScope(technician, randomUUID());

    expect(attempt).toThrow(RemoteSessionHistoryTechnicianForbiddenException);

    try {
      attempt();
    } catch (error) {
      const exception =
        error as RemoteSessionHistoryTechnicianForbiddenException;
      expect(exception.getStatus()).toBe(403);
      expect(exception.getResponse()).toMatchObject({
        statusCode: 403,
        code: REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN,
      });
    }
  });

  it('tecnico que pide el id de un admin: tambien 403', () => {
    expect(() => resolveHistoryTechnicianScope(technician, admin.id)).toThrow(
      RemoteSessionHistoryTechnicianForbiddenException,
    );
  });

  it('admin sin filtro: todos los tecnicos', () => {
    expect(resolveHistoryTechnicianScope(admin, undefined)).toBeUndefined();
  });

  it('admin con filtro: el tecnico pedido', () => {
    const other = randomUUID();

    expect(resolveHistoryTechnicianScope(admin, other)).toBe(other);
  });

  it('admin que ademas es tecnico: alcance de admin', () => {
    expect(
      resolveHistoryTechnicianScope(adminAndTechnician, undefined),
    ).toBeUndefined();
  });
});

describe('resolveHistoryCriteria', () => {
  it('valores por defecto: CLOSED, pagina 1, 20 por pagina, sin fechas', () => {
    expect(resolveHistoryCriteria({}, technician)).toEqual({
      status: RemoteSessionStatus.CLOSED,
      technicianId: technician.id,
      deviceId: undefined,
      dateFrom: undefined,
      dateTo: undefined,
      page: 1,
      limit: 20,
    });
  });

  it('convierte las fechas respetando su zona', () => {
    const criteria = resolveHistoryCriteria(
      {
        dateFrom: '2026-12-01T00:00:00-03:00',
        dateTo: '2026-12-02T00:00:00Z',
      },
      admin,
    );

    expect(criteria.dateFrom?.toISOString()).toBe('2026-12-01T03:00:00.000Z');
    expect(criteria.dateTo?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
  });

  it.each([
    [
      'dateTo anterior a dateFrom',
      '2026-12-02T00:00:00Z',
      '2026-12-01T00:00:00Z',
    ],
    ['dateTo igual a dateFrom', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'],
    [
      'el mismo instante en zonas distintas',
      '2026-12-01T03:00:00Z',
      '2026-12-01T00:00:00-03:00',
    ],
  ])('%s: 400', (_, dateFrom, dateTo) => {
    expect(() => resolveHistoryCriteria({ dateFrom, dateTo }, admin)).toThrow(
      BadRequestException,
    );
  });

  it('tecnico que pide otro tecnico: 403 aunque el resto sea valido', () => {
    // Un tecnico que pide otro tecnico recibe 403 aunque el rango sea valido.
    expect(() =>
      resolveHistoryCriteria({ technicianId: randomUUID() }, technician),
    ).toThrow(RemoteSessionHistoryTechnicianForbiddenException);
  });
});

describe('activeDurationSeconds', () => {
  it('endedAt - connectedAt, truncado a segundos', () => {
    expect(
      activeDurationSeconds({
        connectedAt: at('2026-12-01T10:00:20.000Z'),
        endedAt: at('2026-12-01T10:15:45.900Z'),
      }),
    ).toBe(925);
  });

  it('no cuenta el tiempo en CONNECTING (createdAt no interviene)', () => {
    const session = buildSession({
      createdAt: at('2026-12-01T09:00:00.000Z'),
      connectedAt: at('2026-12-01T10:00:00.000Z'),
      endedAt: at('2026-12-01T10:01:00.000Z'),
    });

    expect(activeDurationSeconds(session)).toBe(60);
  });

  it('cerrada sin haber llegado a ACTIVE: null, no 0 ni endedAt - createdAt', () => {
    expect(
      activeDurationSeconds({
        connectedAt: null,
        endedAt: at('2026-12-01T10:02:00.000Z'),
      }),
    ).toBeNull();
  });

  it('sesion viva: null', () => {
    expect(
      activeDurationSeconds({
        connectedAt: at('2026-12-01T10:00:00.000Z'),
        endedAt: null,
      }),
    ).toBeNull();
    expect(
      activeDurationSeconds({ connectedAt: null, endedAt: null }),
    ).toBeNull();
  });

  it('cierre en el mismo milisegundo que la activacion: 0', () => {
    expect(
      activeDurationSeconds({
        connectedAt: at('2026-12-01T10:00:00.000Z'),
        endedAt: at('2026-12-01T10:00:00.000Z'),
      }),
    ).toBe(0);
  });

  it('reloj ajustado hacia atras entre ambas marcas: 0, nunca negativo', () => {
    expect(
      activeDurationSeconds({
        connectedAt: at('2026-12-01T10:00:05.000Z'),
        endedAt: at('2026-12-01T10:00:00.000Z'),
      }),
    ).toBe(0);
  });
});

describe('RemoteSessionHistoryItemDto.fromEntity', () => {
  it.each([
    RemoteSessionEndedBy.TECHNICIAN,
    RemoteSessionEndedBy.DEVICE,
    RemoteSessionEndedBy.SYSTEM,
  ])('conserva endedBy %s tal cual', (endedBy) => {
    expect(
      RemoteSessionHistoryItemDto.fromEntity(buildSession({ endedBy })).endedBy,
    ).toBe(endedBy);
  });

  it('expone exactamente los campos del contrato, sin datos sensibles', () => {
    const session = buildSession();
    const item = RemoteSessionHistoryItemDto.fromEntity(session);

    expect(item).toEqual({
      id: session.id,
      supportRequestId: session.supportRequestId,
      status: RemoteSessionStatus.CLOSED,
      createdAt: session.createdAt,
      connectedAt: session.connectedAt,
      endedAt: session.endedAt,
      endedBy: RemoteSessionEndedBy.TECHNICIAN,
      activeDurationSeconds: 925,
      device: {
        id: device.id,
        publicId: '384-729-142',
        name: 'Tablet Tolva 01',
        alias: null,
      },
      technician: { id: technician.id, name: 'Ana Tecnica' },
    });

    const json = JSON.stringify(item);
    for (const forbidden of [
      'hash-que-nunca-debe-salir',
      'ana@acme.com',
      'password',
      'tokenVersion',
      'roles',
      'isActive',
      'isOnline',
      'SM-X210',
    ])
      expect(json).not.toContain(forbidden);
  });

  it('sesion CONNECTING: sin conexion, sin cierre y sin duracion', () => {
    const item = RemoteSessionHistoryItemDto.fromEntity(
      buildSession({
        status: RemoteSessionStatus.CONNECTING,
        connectedAt: null,
        endedAt: null,
        endedBy: null,
      }),
    );

    expect(item).toMatchObject({
      status: RemoteSessionStatus.CONNECTING,
      connectedAt: null,
      endedAt: null,
      endedBy: null,
      activeDurationSeconds: null,
    });
  });

  it('sesion ACTIVE: connectedAt presente pero duracion null', () => {
    const item = RemoteSessionHistoryItemDto.fromEntity(
      buildSession({
        status: RemoteSessionStatus.ACTIVE,
        endedAt: null,
        endedBy: null,
      }),
    );

    expect(item.connectedAt).toEqual(at('2026-12-01T10:00:20.000Z'));
    expect(item.activeDurationSeconds).toBeNull();
  });
});

/**
 * QueryBuilder falso que registra lo que el servicio le pide. Suficiente para
 * comprobar el SQL que se construye: parametros enlazados, orden y paginacion.
 */
class RecordingQueryBuilder {
  readonly calls: Array<[string, ...unknown[]]> = [];

  constructor(
    private readonly rows: RemoteSession[],
    private readonly total: number,
  ) {}

  private record(name: string, ...args: unknown[]): this {
    this.calls.push([name, ...args]);
    return this;
  }

  innerJoin = (...args: unknown[]) => this.record('innerJoin', ...args);
  select = (...args: unknown[]) => this.record('select', ...args);
  where = (...args: unknown[]) => this.record('where', ...args);
  andWhere = (...args: unknown[]) => this.record('andWhere', ...args);
  orderBy = (...args: unknown[]) => this.record('orderBy', ...args);
  addOrderBy = (...args: unknown[]) => this.record('addOrderBy', ...args);
  offset = (...args: unknown[]) => this.record('offset', ...args);
  limit = (...args: unknown[]) => this.record('limit', ...args);
  getMany = () => Promise.resolve(this.rows);
  getRawOne = () => Promise.resolve({ total: String(this.total) });

  named(name: string): unknown[][] {
    return this.calls
      .filter(([call]) => call === name)
      .map(([, ...args]) => args);
  }
}

describe('RemoteSessionHistoryService.findHistory', () => {
  const setup = (rows: RemoteSession[], total: number) => {
    const builders: RecordingQueryBuilder[] = [];
    const isolationLevels: string[] = [];

    const manager = {
      createQueryBuilder: jest.fn(() => {
        const builder = new RecordingQueryBuilder(rows, total);
        builders.push(builder);
        return builder;
      }),
    };

    const dataSource = {
      transaction: jest.fn(
        (isolation: string, work: (m: typeof manager) => Promise<unknown>) => {
          isolationLevels.push(isolation);
          return work(manager);
        },
      ),
    } as unknown as DataSource;

    const service = new RemoteSessionHistoryService(dataSource);

    return {
      service,
      builders,
      isolationLevels,
      page: () => builders[0],
      count: () => builders[1],
    };
  };

  it('pagina y total en una sola transaccion REPEATABLE READ', async () => {
    const { service, builders, isolationLevels } = setup([], 0);

    await service.findHistory({}, technician);

    expect(isolationLevels).toEqual(['REPEATABLE READ']);
    expect(builders).toHaveLength(2);
  });

  it('tecnico por defecto: CLOSED + su id, orden createdAt DESC, id DESC, LIMIT 20 OFFSET 0', async () => {
    const { service, page, count } = setup([], 0);

    await service.findHistory({}, technician);

    expect(page().named('where')).toEqual([
      ['session.status = :status', { status: RemoteSessionStatus.CLOSED }],
    ]);
    expect(page().named('andWhere')).toEqual([
      ['session.technicianId = :technicianId', { technicianId: technician.id }],
    ]);
    expect(page().named('orderBy')).toEqual([['session.createdAt', 'DESC']]);
    expect(page().named('addOrderBy')).toEqual([['session.id', 'DESC']]);
    expect(page().named('offset')).toEqual([[0]]);
    expect(page().named('limit')).toEqual([[20]]);

    // El conteo usa exactamente los mismos filtros, sin JOIN, orden ni pagina.
    expect(count().named('where')).toEqual(page().named('where'));
    expect(count().named('andWhere')).toEqual(page().named('andWhere'));
    expect(count().named('innerJoin')).toEqual([]);
    expect(count().named('orderBy')).toEqual([]);
    expect(count().named('limit')).toEqual([]);
  });

  it('admin sin filtros: ninguna restriccion de tecnico', async () => {
    const { service, page } = setup([], 0);

    await service.findHistory({}, admin);

    expect(page().named('andWhere')).toEqual([]);
  });

  it('todos los filtros, como parametros enlazados; OFFSET (page-1)*limit', async () => {
    const { service, page } = setup([], 0);
    const deviceId = randomUUID();
    const technicianId = randomUUID();

    await service.findHistory(
      {
        page: 4,
        limit: 25,
        status: RemoteSessionStatus.ACTIVE,
        deviceId,
        technicianId,
        dateFrom: '2026-12-01T00:00:00Z',
        dateTo: '2026-12-08T00:00:00Z',
      },
      admin,
    );

    expect(page().named('where')).toEqual([
      ['session.status = :status', { status: RemoteSessionStatus.ACTIVE }],
    ]);
    expect(page().named('andWhere')).toEqual([
      ['session.technicianId = :technicianId', { technicianId }],
      ['session.deviceId = :deviceId', { deviceId }],
      [
        'session.createdAt >= :dateFrom',
        { dateFrom: at('2026-12-01T00:00:00Z') },
      ],
      ['session.createdAt < :dateTo', { dateTo: at('2026-12-08T00:00:00Z') }],
    ]);
    expect(page().named('offset')).toEqual([[75]]);
    expect(page().named('limit')).toEqual([[25]]);
  });

  it('un tecnico con deviceId sigue limitado a sus propias sesiones', async () => {
    const { service, page } = setup([], 0);
    const deviceId = randomUUID();

    await service.findHistory({ deviceId }, technician);

    expect(page().named('andWhere')).toEqual([
      ['session.technicianId = :technicianId', { technicianId: technician.id }],
      ['session.deviceId = :deviceId', { deviceId }],
    ]);
  });

  it('selecciona solo columnas publicas del tecnico y del dispositivo', async () => {
    const { service, page } = setup([], 0);

    await service.findHistory({}, admin);

    const [columns] = page().named('select')[0] as [string[]];
    expect(columns.filter((c) => c.startsWith('technician.'))).toEqual([
      'technician.id',
      'technician.fullName',
    ]);
    expect(columns.filter((c) => c.startsWith('device.'))).toEqual([
      'device.id',
      'device.publicId',
      'device.name',
      'device.alias',
    ]);
  });

  it('tecnico que pide otro tecnico: 403 sin consultar la base', async () => {
    const { service, builders, isolationLevels } = setup([], 0);

    await expect(
      service.findHistory({ technicianId: randomUUID() }, technician),
    ).rejects.toBeInstanceOf(RemoteSessionHistoryTechnicianForbiddenException);

    expect(isolationLevels).toEqual([]);
    expect(builders).toEqual([]);
  });

  it('rango invertido: 400 sin consultar la base', async () => {
    const { service, builders } = setup([], 0);
    const query: QueryRemoteSessionHistoryDto = {
      dateFrom: '2026-12-08T00:00:00Z',
      dateTo: '2026-12-01T00:00:00Z',
    };

    await expect(service.findHistory(query, admin)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(builders).toEqual([]);
  });

  it.each([
    [0, 20, 0],
    [1, 20, 1],
    [20, 20, 1],
    [21, 20, 2],
    [250, 100, 3],
  ])('total %i con limit %i: totalPages %i', async (total, limit, pages) => {
    const { service } = setup([], total);

    const response = await service.findHistory({ limit }, admin);

    expect(response).toMatchObject({
      total,
      limit,
      page: 1,
      totalPages: pages,
    });
  });

  it('mapea las filas con el DTO del historial', async () => {
    const session = buildSession();
    const { service } = setup([session], 1);

    const response = await service.findHistory({}, technician);

    expect(response.items).toEqual([
      RemoteSessionHistoryItemDto.fromEntity(session),
    ]);
  });
});
