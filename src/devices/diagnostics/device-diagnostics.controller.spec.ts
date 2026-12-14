import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { Server } from 'http';
import * as request from 'supertest';
import { DataSource, FindOneOptions, FindOperator } from 'typeorm';
import { DeviceAuthService } from '../auth/device-auth.service';
import { DeviceCredentialsService } from '../auth/device-credentials.service';
import { DeviceJwtGuard } from '../auth/guards/device-jwt.guard';
import { DEVICE_TOKEN_TYPE } from '../auth/interfaces/device-jwt-payload.interface';
import { DeviceJwtStrategy } from '../auth/strategies/device-jwt.strategy';
import { DeviceCredential } from '../entities/device-credential.entity';
import { Device } from '../entities/device.entity';
import { DeviceDiagnosticsController } from './device-diagnostics.controller';
import { DeviceDiagnosticsService } from './device-diagnostics.service';

/**
 * Contrato HTTP de `POST /device/diagnostics` con la autenticacion REAL del
 * dispositivo: `JwtService`, `DeviceJwtStrategy`, `DeviceJwtGuard`,
 * `DeviceAuthService` y el `ValidationPipe` de `main.ts`.
 *
 * Solo PostgreSQL se sustituye: un almacen en memoria que comparten el guard
 * (al autenticar) y `DeviceDiagnosticsService` (al escribir), para poder
 * revocar ENTRE las dos cosas. La misma bateria con PostgreSQL de verdad esta
 * en `test/device-diagnostics.db-spec.ts`.
 */

const DEVICE_JWT_SECRET = 'device-secret-for-diagnostics-tests';
const USER_JWT_SECRET = 'user-secret-for-diagnostics-tests';

const sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const VALID_BODY = {
  appVersion: '1.4.0',
  appBuildNumber: '42',
  batteryLevel: 78,
  isCharging: true,
};

describe('DeviceDiagnosticsController (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let jwtService: JwtService;

  let devices: Device[];
  let credentials: DeviceCredential[];
  /** Se ejecuta al abrir la transaccion de escritura, antes de leer nada. */
  let onTransaction: (() => void) | null;

  const deviceRepository = {
    findOneBy: jest.fn((where: { id: string }) =>
      Promise.resolve(devices.find((d) => d.id === where.id) ?? null),
    ),
  };

  const deviceCredentialRepository = {
    findOne: jest.fn((options: FindOneOptions<DeviceCredential>) => {
      const where = options.where as unknown as { deviceId: string };

      return Promise.resolve(
        credentials.find(
          (c) => c.deviceId === where.deviceId && c.revokedAt === null,
        ) ?? null,
      );
    }),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };

  /** La parte de `EntityManager` que usa `DeviceDiagnosticsService`. */
  const manager = {
    findOne: jest.fn((_entity: unknown, options: { where: { id: string } }) =>
      Promise.resolve(devices.find((d) => d.id === options.where.id) ?? null),
    ),
    existsBy: jest.fn(
      (
        _entity: unknown,
        where: { id: string; deviceId: string; revokedAt: FindOperator<null> },
      ) =>
        Promise.resolve(
          credentials.some(
            (c) =>
              c.id === where.id &&
              c.deviceId === where.deviceId &&
              c.revokedAt === null,
          ),
        ),
    ),
    findOneByOrFail: jest.fn(),
    createQueryBuilder: jest.fn(() => {
      let values: Record<string, unknown> = {};
      let deviceId = '';
      const builder = {
        update: () => builder,
        set: (v: Record<string, unknown>) => ((values = v), builder),
        where: (_sql: string, p: { deviceId: string }) => (
          (deviceId = p.deviceId), builder
        ),
        andWhere: () => builder,
        execute: () => {
          const device = devices.find((d) => d.id === deviceId)!;
          for (const [key, value] of Object.entries(values))
            if (typeof value !== 'function')
              (device as unknown as Record<string, unknown>)[key] = value;
          return Promise.resolve({ affected: 1 });
        },
      };
      return builder;
    }),
  };

  const dataSource = {
    transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) => {
      onTransaction?.();
      return work(manager);
    }),
  };

  const config: Record<string, string> = {
    DEVICE_JWT_SECRET,
    JWT_SECRET_KEY: USER_JWT_SECRET,
  };

  /** Dispositivo enrolado con su credencial vigente y un Device JWT. */
  const enroll = (): {
    device: Device;
    credentialId: string;
    token: string;
  } => {
    const device = {
      id: randomUUID(),
      publicId: '384-729-142',
      name: 'Tablet Recepcion',
      isActive: true,
      diagnosticsAppVersion: null,
      diagnosticsAppBuildNumber: null,
      diagnosticsBatteryLevel: null,
      diagnosticsIsCharging: null,
      diagnosticsReportedAt: null,
    } as Device;
    devices.push(device);

    return { device, ...issueCredential(device.id) };
  };

  /** Lo que hace un (re)enrolamiento: revoca la vigente y emite otra. */
  const issueCredential = (
    deviceId: string,
  ): { credentialId: string; token: string } => {
    for (const c of credentials)
      if (c.deviceId === deviceId && c.revokedAt === null)
        c.revokedAt = new Date();

    const credentialId = randomUUID();
    credentials.push({
      id: credentialId,
      deviceId,
      secretHash: sha256(randomBytes(32).toString('base64url')),
      lastUsedAt: null,
      revokedAt: null,
    } as DeviceCredential);

    return {
      credentialId,
      token: jwtService.sign({
        sub: deviceId,
        tokenType: DEVICE_TOKEN_TYPE,
        credentialId,
      }),
    };
  };

  const publish = (token: string | null, body: unknown = VALID_BODY) => {
    const req = request(server).post('/device/diagnostics');
    if (token) void req.set('Authorization', `Bearer ${token}`);
    return req.send(body as object);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({
          secret: DEVICE_JWT_SECRET,
          signOptions: { expiresIn: '24h' },
        }),
      ],
      controllers: [DeviceDiagnosticsController],
      providers: [
        DeviceDiagnosticsService,
        DeviceAuthService,
        DeviceCredentialsService,
        DeviceJwtStrategy,
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
        { provide: DataSource, useValue: dataSource },
        { provide: getRepositoryToken(Device), useValue: deviceRepository },
        {
          provide: getRepositoryToken(DeviceCredential),
          useValue: deviceCredentialRepository,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useLogger(false);
    // Mismas reglas que `main.ts`.
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    server = app.getHttpServer() as Server;
    jwtService = app.get(JwtService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    devices = [];
    credentials = [];
    onTransaction = null;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('dispositivo autenticado', () => {
    it('200 y guarda el diagnostico en SU fila, con la hora del servidor', async () => {
      const { device, token } = enroll();
      const other = enroll().device;
      const before = Date.now();

      const response = await publish(token).expect(200);

      const body = response.body as {
        applied: boolean;
        diagnostics: Record<string, unknown>;
      };
      expect(Object.keys(body).sort()).toEqual(['applied', 'diagnostics']);
      expect(body.applied).toBe(true);
      expect(body.diagnostics).toEqual({
        appVersion: '1.4.0',
        appBuildNumber: '42',
        batteryLevel: 78,
        isCharging: true,
        reportedAt: expect.any(String) as string,
      });

      const reportedAt = new Date(body.diagnostics.reportedAt as string);
      expect(reportedAt.toISOString()).toBe(body.diagnostics.reportedAt);
      expect(reportedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(reportedAt.getTime()).toBeLessThanOrEqual(Date.now());

      expect(device.diagnosticsBatteryLevel).toBe(78);
      expect(other.diagnosticsReportedAt).toBeNull();
    });

    it('la respuesta no lleva identificadores, credenciales ni tokens', async () => {
      const { device, credentialId, token } = enroll();

      const response = await publish(token).expect(200);
      const raw = JSON.stringify(response.body);

      for (const secret of [device.id, credentialId, token, 'secretHash'])
        expect(raw).not.toContain(secret);
    });
  });

  describe('autenticacion', () => {
    it('sin token: 401 y no se abre ninguna transaccion', async () => {
      await publish(null).expect(401);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('token de tecnico (JWT de usuario): 401', async () => {
      const { device } = enroll();
      const userToken = new JwtService({ secret: USER_JWT_SECRET }).sign({
        id: device.id,
      });

      await publish(userToken).expect(401);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('token firmado con el secreto de dispositivos pero sin tokenType "device": 401', async () => {
      const { device, credentialId } = enroll();
      const forged = jwtService.sign({
        sub: device.id,
        tokenType: 'user',
        credentialId,
      });

      await publish(forged).expect(401);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('Device JWT vencido: 401', async () => {
      const { device, credentialId } = enroll();
      const expired = jwtService.sign(
        { sub: device.id, tokenType: DEVICE_TOKEN_TYPE, credentialId },
        { expiresIn: -10 },
      );

      await publish(expired).expect(401);
    });

    it('dispositivo inactivo: 401 desde el guard', async () => {
      const { device, token } = enroll();
      device.isActive = false;

      await publish(token).expect(401);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(device.diagnosticsReportedAt).toBeNull();
    });

    it('credencial revocada por un re-enrolamiento: el token viejo da 401 y el nuevo publica', async () => {
      const { device, token: oldToken } = enroll();
      const { token: newToken } = issueCredential(device.id);

      await publish(oldToken).expect(401);
      expect(device.diagnosticsReportedAt).toBeNull();

      await publish(newToken).expect(200);
      expect(device.diagnosticsReportedAt).toBeInstanceOf(Date);
    });
  });

  describe('revocacion entre el guard y la escritura', () => {
    it('desactivacion confirmada mientras la peticion esperaba: 401 y nada escrito', async () => {
      const { device, token } = enroll();
      onTransaction = () => (device.isActive = false);

      const response = await publish(token).expect(401);

      expect(response.body).not.toHaveProperty('code');
      expect(device.diagnosticsReportedAt).toBeNull();
    });

    it('re-enrolamiento confirmado mientras la peticion esperaba: 401 y nada escrito', async () => {
      const { device, token } = enroll();
      onTransaction = () => issueCredential(device.id);

      await publish(token).expect(401);
      expect(device.diagnosticsReportedAt).toBeNull();
    });
  });

  describe('el body no elige el dispositivo', () => {
    it.each([
      ['deviceId de otro dispositivo', 'deviceId'],
      ['publicId', 'publicId'],
      ['credentialId', 'credentialId'],
      ['deviceSecret', 'deviceSecret'],
      ['hora del cliente', 'reportedAt'],
    ])('%s: 400 y no se escribe nada', async (_title, field) => {
      const { token } = enroll();
      const victim = enroll().device;

      const response = await publish(token, {
        ...VALID_BODY,
        [field]: field === 'deviceId' ? victim.id : 'x',
      }).expect(400);

      expect(JSON.stringify(response.body)).toContain(
        `property ${field} should not exist`,
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(victim.diagnosticsReportedAt).toBeNull();
    });

    it('valores invalidos: 400 antes de tocar la base', async () => {
      const { token } = enroll();

      for (const body of [
        { batteryLevel: 101 },
        { batteryLevel: -1 },
        { batteryLevel: 50.5 },
        { batteryLevel: '50' },
        { isCharging: 'true' },
        { appVersion: '' },
        { appBuildNumber: 'x'.repeat(33) },
      ])
        await publish(token, body).expect(400);

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('sin ninguna lectura con valor: 400', async () => {
      const { token } = enroll();

      await publish(token, {}).expect(400);
      await publish(token, { batteryLevel: null, isCharging: null }).expect(
        400,
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  it('error de PostgreSQL al autenticar: 500 sin escribir nada', async () => {
    const { device, token } = enroll();
    deviceRepository.findOneBy.mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      }),
    );

    const response = await publish(token).expect(500);

    expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
    expect(device.diagnosticsReportedAt).toBeNull();
  });

  it('error de PostgreSQL al escribir: 500 sin el mensaje del driver', async () => {
    const { device, token } = enroll();
    onTransaction = () => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      });
    };

    const response = await publish(token).expect(500);

    expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
    expect(device.diagnosticsReportedAt).toBeNull();
  });
});

/**
 * Si algun dia la ruta quedara protegida por un guard que no deja la
 * credencial en la request, la peticion debe fallar: nunca escribir sin poder
 * revalidar la credencial.
 */
describe('DeviceDiagnosticsController sin credencial en la request', () => {
  it('500 y el servicio no se llama', async () => {
    const service = { publish: jest.fn() };

    class OnlyDeviceGuard implements CanActivate {
      canActivate(context: ExecutionContext): boolean {
        context.switchToHttp().getRequest<{ device?: Device }>().device = {
          id: randomUUID(),
        } as Device;
        return true;
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [DeviceDiagnosticsController],
      providers: [{ provide: DeviceDiagnosticsService, useValue: service }],
    })
      .overrideGuard(DeviceJwtGuard)
      .useClass(OnlyDeviceGuard)
      .compile();

    const app = moduleRef.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    try {
      await request(app.getHttpServer() as Server)
        .post('/device/diagnostics')
        .send(VALID_BODY)
        .expect(500);

      expect(service.publish).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
