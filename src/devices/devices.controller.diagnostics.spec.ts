import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { Server } from 'http';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { User } from '../auth/entities/user.entity';
import { ValidRoles } from '../auth/interfaces/valid-roles';
import { RemoteSessionsService } from '../remote-sessions/remote-sessions.service';
import { SupportRequestsService } from '../support-requests/support-requests.service';
import { DeviceCredentialsService } from './auth/device-credentials.service';
import { IdentityRevocationService } from '../revocation/identity-revocation.service';
import { DeviceEnrollmentService } from './device-enrollment.service';
import { DevicesController } from './devices.controller';
import { DeviceUpdatesNotifier } from './device-updates.notifier';
import { DevicesService } from './devices.service';
import { Device } from './entities/device.entity';
import { DevicePresenceTimestampsService } from './presence/device-presence-timestamps.service';
import { DevicePresenceService } from './presence/device-presence.service';

/**
 * `diagnostics` en la API administrativa (`GET /devices`, `GET /devices/:id`).
 *
 * `DevicesService` y `DeviceResponseDto` son los reales; la autenticacion del
 * tecnico se sustituye por un guard que traduce un bearer conocido en un
 * usuario, y `UserRoleGuard` es el de verdad: los roles de estas rutas son
 * parte del contrato y no cambian por anadir el diagnostico.
 */

const buildUser = (roles: ValidRoles[]): User =>
  ({
    id: randomUUID(),
    email: `${roles.join('-')}@acme.com`,
    password: 'hash-que-nunca-debe-salir',
    fullName: `Usuario ${roles.join(' ')}`,
    isActive: true,
    roles,
  }) as User;

const usersByToken: Record<string, User> = {
  'admin-token': buildUser([ValidRoles.admin]),
  'tecnico-token': buildUser([ValidRoles.tecnico]),
  'user-token': buildUser([ValidRoles.user]),
  'sales-token': buildUser([ValidRoles.sales]),
};

class FakeUserAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string>; user?: User }>();
    const user = usersByToken[(req.headers.authorization ?? '').slice(7)];

    if (!user) throw new UnauthorizedException('Token not valid');

    req.user = user;
    return true;
  }
}

const REPORTED_AT = new Date('2026-12-11T13:45:00.000Z');

const baseDevice = (overrides: Partial<Device>): Device => ({
  id: randomUUID(),
  publicId: '123-456-789',
  name: 'Tablet Recepcion',
  alias: null,
  manufacturer: 'Lenovo',
  model: 'TB-X505F',
  androidVersion: '10',
  appVersion: '1.0.0',
  isActive: true,
  lastConnectedAt: new Date('2026-12-11T12:00:00.000Z'),
  lastDisconnectedAt: new Date('2026-12-11T14:00:00.000Z'),
  diagnosticsAppVersion: null,
  diagnosticsAppBuildNumber: null,
  diagnosticsBatteryLevel: null,
  diagnosticsIsCharging: null,
  diagnosticsReportedAt: null,
  deletedAt: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  ...overrides,
});

/** Nunca publico un diagnostico. */
const withoutDiagnostics = baseDevice({ name: 'Sin diagnostico' });

/** Diagnostico completo. */
const withDiagnostics = baseDevice({
  name: 'Con diagnostico',
  diagnosticsAppVersion: '1.4.0',
  diagnosticsAppBuildNumber: '42',
  diagnosticsBatteryLevel: 78,
  diagnosticsIsCharging: true,
  diagnosticsReportedAt: REPORTED_AT,
});

/** Solo publico la bateria. */
const partialDiagnostics = baseDevice({
  name: 'Diagnostico parcial',
  diagnosticsBatteryLevel: 5,
  diagnosticsReportedAt: REPORTED_AT,
});

/** Campos del objeto dispositivo ANTES de este cambio: todos se conservan. */
const PREVIOUS_FIELDS = [
  'id',
  'publicId',
  'name',
  'alias',
  'manufacturer',
  'model',
  'androidVersion',
  'appVersion',
  'isActive',
  'isOnline',
  'lastConnectedAt',
  'lastDisconnectedAt',
  'createdAt',
  'updatedAt',
];

describe('DevicesController: diagnostics en la API administrativa', () => {
  let app: INestApplication;
  let server: Server;
  const devices = [withoutDiagnostics, withDiagnostics, partialDiagnostics];

  const deviceRepository = {
    find: jest.fn(() => Promise.resolve(devices.map((d) => ({ ...d })))),
    findOneBy: jest.fn((where: { id: string }) =>
      Promise.resolve(devices.find((d) => d.id === where.id) ?? null),
    ),
  };

  const devicesService = { update: jest.fn(), create: jest.fn() };

  const get = (path: string, token?: string) => {
    const req = request(server).get(path);
    if (token) void req.set('Authorization', `Bearer ${token}`);
    return req;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [DevicesController],
      providers: [
        DevicesService,
        { provide: DeviceUpdatesNotifier, useValue: { notify: jest.fn() } },
        DevicePresenceTimestampsService,
        { provide: getRepositoryToken(Device), useValue: deviceRepository },
        {
          provide: DevicePresenceService,
          useValue: { isOnline: () => false },
        },
        { provide: DataSource, useValue: {} },
        { provide: RemoteSessionsService, useValue: {} },
        { provide: IdentityRevocationService, useValue: {} },
        { provide: DeviceEnrollmentService, useValue: {} },
        { provide: SupportRequestsService, useValue: {} },
        { provide: DeviceCredentialsService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard())
      .useClass(FakeUserAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    server = app.getHttpServer() as Server;

    // Para comprobar que el body de escritura ni siquiera llega al servicio.
    const service = app.get(DevicesService);
    jest.spyOn(service, 'update').mockImplementation(devicesService.update);
    jest.spyOn(service, 'create').mockImplementation(devicesService.create);
  });

  beforeEach(() => jest.clearAllMocks());

  afterAll(async () => {
    await app.close();
  });

  const byName = (rows: Array<Record<string, unknown>>, name: string) =>
    rows.find((row) => row.name === name)!;

  describe('GET /devices', () => {
    it('dispositivo sin diagnostico: diagnostics null', async () => {
      const rows = (await get('/devices', 'tecnico-token').expect(200))
        .body as Array<Record<string, unknown>>;

      expect(byName(rows, 'Sin diagnostico').diagnostics).toBeNull();
    });

    it('diagnostico completo, agrupado y con reportedAt en ISO 8601', async () => {
      const rows = (await get('/devices', 'tecnico-token').expect(200))
        .body as Array<Record<string, unknown>>;

      expect(byName(rows, 'Con diagnostico').diagnostics).toEqual({
        appVersion: '1.4.0',
        appBuildNumber: '42',
        batteryLevel: 78,
        isCharging: true,
        reportedAt: '2026-12-11T13:45:00.000Z',
      });
    });

    it('diagnostico parcial: el objeto existe y los datos nunca informados son null', async () => {
      const rows = (await get('/devices', 'tecnico-token').expect(200))
        .body as Array<Record<string, unknown>>;

      expect(byName(rows, 'Diagnostico parcial').diagnostics).toEqual({
        appVersion: null,
        appBuildNumber: null,
        batteryLevel: 5,
        isCharging: null,
        reportedAt: '2026-12-11T13:45:00.000Z',
      });
    });

    it('compatibilidad: los mismos campos de antes mas diagnostics, sin columnas sueltas', async () => {
      const rows = (await get('/devices', 'admin-token').expect(200))
        .body as Array<Record<string, unknown>>;

      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(
          [...PREVIOUS_FIELDS, 'diagnostics'].sort(),
        );
        // La version declarada no se mezcla con la informada.
        expect(row.appVersion).toBe('1.0.0');
        expect(row).not.toHaveProperty('diagnosticsBatteryLevel');
        expect(row).not.toHaveProperty('diagnosticsReportedAt');
      }

      // Un diagnostico no cambia la presencia ni `updatedAt`.
      const reported = byName(rows, 'Con diagnostico');
      expect(reported).toEqual(
        expect.objectContaining({
          isOnline: false,
          lastConnectedAt: '2026-12-11T12:00:00.000Z',
          lastDisconnectedAt: '2026-12-11T14:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        }),
      );
    });

    it('sin credenciales ni secretos en la respuesta', async () => {
      const response = await get('/devices', 'tecnico-token').expect(200);
      const raw = JSON.stringify(response.body);

      for (const field of [
        'secretHash',
        'deviceSecret',
        'credential',
        'token',
        'socket',
        'password',
      ])
        expect(raw.toLowerCase()).not.toContain(field.toLowerCase());
    });

    it('una sola lectura de devices, sin consultas por diagnostico', async () => {
      await get('/devices', 'tecnico-token').expect(200);

      expect(deviceRepository.find).toHaveBeenCalledTimes(1);
      expect(deviceRepository.findOneBy).not.toHaveBeenCalled();
    });
  });

  describe('GET /devices/:id', () => {
    it('con diagnostico: el mismo objeto que en la lista', async () => {
      const response = await get(
        `/devices/${withDiagnostics.id}`,
        'tecnico-token',
      ).expect(200);
      const list = (await get('/devices', 'tecnico-token').expect(200))
        .body as Array<Record<string, unknown>>;

      expect(response.body).toEqual(byName(list, 'Con diagnostico'));
    });

    it('sin diagnostico: diagnostics null', async () => {
      const response = await get(
        `/devices/${withoutDiagnostics.id}`,
        'admin-token',
      ).expect(200);

      expect(
        (response.body as { diagnostics: unknown }).diagnostics,
      ).toBeNull();
    });
  });

  describe('permisos de lectura: los mismos de siempre', () => {
    it.each([
      ['admin', 'admin-token', 200],
      ['tecnico', 'tecnico-token', 200],
      ['user', 'user-token', 403],
      ['sales', 'sales-token', 403],
      ['token desconocido (p. ej. un Device JWT)', 'device-jwt', 401],
    ])('%s: %p', async (_title, token, status) => {
      await get('/devices', token).expect(status);
      await get(`/devices/${withDiagnostics.id}`, token).expect(status);
    });

    it('sin token: 401', async () => {
      await get('/devices').expect(401);
      await get(`/devices/${withDiagnostics.id}`).expect(401);
    });
  });

  describe('un tecnico no puede escribir el diagnostico', () => {
    it.each([
      'diagnostics',
      'diagnosticsAppVersion',
      'diagnosticsBatteryLevel',
      'diagnosticsReportedAt',
    ])('PATCH y POST /devices con %s: 400', async (field) => {
      const value =
        field === 'diagnostics' ? { batteryLevel: 1 } : 'valor-falso';

      await request(server)
        .patch(`/devices/${withDiagnostics.id}`)
        .set('Authorization', 'Bearer admin-token')
        .send({ name: 'x', [field]: value })
        .expect(400);

      await request(server)
        .post('/devices')
        .set('Authorization', 'Bearer admin-token')
        .send({ name: 'x', [field]: value })
        .expect(400);

      expect(devicesService.update).not.toHaveBeenCalled();
      expect(devicesService.create).not.toHaveBeenCalled();
    });
  });
});
