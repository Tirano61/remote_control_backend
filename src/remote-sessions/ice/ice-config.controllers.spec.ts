import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { Server } from 'http';
import * as request from 'supertest';
import { DataSource, FindOneOptions } from 'typeorm';
import { AuthService } from '../../auth/auth.service';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { ICE_CONFIG, IceConfig } from '../../config/ice.config';
import { DeviceAuthService } from '../../devices/auth/device-auth.service';
import { DeviceCredentialsService } from '../../devices/auth/device-credentials.service';
import { DEVICE_TOKEN_TYPE } from '../../devices/auth/interfaces/device-jwt-payload.interface';
import { DeviceJwtStrategy } from '../../devices/auth/strategies/device-jwt.strategy';
import { DeviceCredential } from '../../devices/entities/device-credential.entity';
import { Device } from '../../devices/entities/device.entity';
import { DevicePresenceService } from '../../devices/presence/device-presence.service';
import { DeviceRealtimeService } from '../../devices/realtime/device-realtime.service';
import { IdentityRevocationService } from '../../revocation/identity-revocation.service';
import { TechnicianRealtimeService } from '../../signaling/realtime/technician-realtime.service';
import { RemoteSession } from '../entities/remote-session.entity';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';
import { RemoteSessionsService } from '../remote-sessions.service';
import { DeviceRemoteSessionIceConfigController } from './device-remote-session-ice-config.controller';
import {
  ICE_CONFIG_RATE_LIMIT,
  ICE_CONFIG_RATE_LIMITED,
} from './ice-config-rate-limit';
import { IceConfigService } from './ice-config.service';
import { RemoteSessionIceConfigController } from './remote-session-ice-config.controller';

/**
 * Contrato HTTP de los dos `ice-config` con la autenticacion REAL de las dos
 * identidades (estrategias, guards y roles) y el `ValidationPipe` de `main.ts`.
 * Solo PostgreSQL se sustituye por memoria; con PostgreSQL de verdad, los locks
 * y las carreras estan en `test/ice-config.db-spec.ts`.
 */

const USER_JWT_SECRET = 'user-secret-for-ice-tests';
const DEVICE_JWT_SECRET = 'device-secret-for-ice-tests';
const TURN_SECRET = 'turn-secret-for-ice-http-tests-0123456789';

const ICE: IceConfig = {
  stunUrls: ['stun:turn.example.net:3478'],
  turn: {
    urls: ['turn:turn.example.net:3478?transport=udp'],
    authSecret: TURN_SECRET,
    credentialTtlSeconds: 600,
  },
};

interface IceBody {
  iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  iceTransportPolicy: string;
  expiresAt: string;
  ttlSeconds: number;
}

describe('ice-config (HTTP)', () => {
  let app: INestApplication;
  let server: Server;

  let users: User[];
  let devices: Device[];
  let credentials: DeviceCredential[];
  let sessions: RemoteSession[];
  /** Entre el guard y la relectura bajo lock. */
  let onTransaction: (() => void) | null;

  const userJwt = new JwtService({ secret: USER_JWT_SECRET });
  const deviceJwt = new JwtService({ secret: DEVICE_JWT_SECRET });

  /** Una COPIA de la fila, como PostgreSQL: lo ya leido no cambia despues. */
  const match = <T extends object>(rows: T[], where: Partial<T>): T | null => {
    const row = rows.find((candidate) =>
      (Object.keys(where) as Array<keyof T>).every(
        (key) => candidate[key] === where[key],
      ),
    );

    return row ? { ...row } : null;
  };

  const currentCredential = (deviceId: string) =>
    credentials.find((c) => c.deviceId === deviceId && c.revokedAt === null);

  const manager = {
    findOne: jest.fn((entity: unknown, options: FindOneOptions<never>) => {
      const where = options.where as object;

      return Promise.resolve(
        entity === User
          ? match(users, where)
          : entity === Device
            ? match(devices, where)
            : match(sessions, where),
      );
    }),
    existsBy: jest.fn(
      (_entity: unknown, where: { id: string; deviceId: string }) =>
        Promise.resolve(currentCredential(where.deviceId)?.id === where.id),
    ),
  };

  const dataSource = {
    transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) => {
      onTransaction?.();
      return work(manager);
    }),
  };

  const config: Record<string, string> = {
    JWT_SECRET_KEY: USER_JWT_SECRET,
    DEVICE_JWT_SECRET,
  };

  const technician = (roles = [ValidRoles.tecnico]) => {
    const user = {
      id: randomUUID(),
      fullName: 'Tecnica',
      email: `${randomUUID()}@test.local`,
      isActive: true,
      roles,
      tokenVersion: 0,
    } as User;
    users.push(user);

    return { user, token: userJwt.sign({ id: user.id, tokenVersion: 0 }) };
  };

  const issueCredential = (deviceId: string) => {
    const current = currentCredential(deviceId);
    if (current) current.revokedAt = new Date();

    const credentialId = randomUUID();
    credentials.push({
      id: credentialId,
      deviceId,
      revokedAt: null,
    } as DeviceCredential);

    return deviceJwt.sign({
      sub: deviceId,
      tokenType: DEVICE_TOKEN_TYPE,
      credentialId,
    });
  };

  const enrolled = () => {
    const device = { id: randomUUID(), isActive: true } as Device;
    devices.push(device);

    return { device, token: issueCredential(device.id) };
  };

  const sessionOf = (technicianId: string, deviceId: string) => {
    const session = {
      id: randomUUID(),
      technicianId,
      deviceId,
      status: RemoteSessionStatus.CONNECTING,
    } as RemoteSession;
    sessions.push(session);

    return session;
  };

  const get = (path: string, token?: string) => {
    const req = request(server).get(path);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  const byTechnician = (id: string, token?: string) =>
    get(`/remote-sessions/${id}/ice-config`, token);
  const byDevice = (id: string, token?: string) =>
    get(`/device/remote-sessions/${id}/ice-config`, token);

  const turnOf = (body: unknown) =>
    (body as IceBody).iceServers.find(({ username }) => username)!;

  beforeEach(async () => {
    jest.clearAllMocks();
    users = [];
    devices = [];
    credentials = [];
    sessions = [];
    onTransaction = null;

    // Una aplicacion por prueba: el limite de peticiones es por instancia.
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: 'no-se-usa-para-firmar-aqui' }),
      ],
      controllers: [
        DeviceRemoteSessionIceConfigController,
        RemoteSessionIceConfigController,
      ],
      providers: [
        IceConfigService,
        RemoteSessionsService,
        IdentityRevocationService,
        AuthService,
        JwtStrategy,
        DeviceAuthService,
        DeviceCredentialsService,
        DeviceJwtStrategy,
        { provide: ICE_CONFIG, useValue: ICE },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => config[key] },
        },
        { provide: DataSource, useValue: dataSource },
        { provide: DevicePresenceService, useValue: {} },
        { provide: DeviceRealtimeService, useValue: {} },
        { provide: TechnicianRealtimeService, useValue: {} },
        { provide: getRepositoryToken(RemoteSession), useValue: {} },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOneBy: (where: Partial<User>) =>
              Promise.resolve(match(users, where)),
          },
        },
        {
          provide: getRepositoryToken(Device),
          useValue: {
            findOneBy: (where: Partial<Device>) =>
              Promise.resolve(match(devices, where)),
          },
        },
        {
          provide: getRepositoryToken(DeviceCredential),
          useValue: {
            findOne: ({ where }: { where: { deviceId: string } }) =>
              Promise.resolve(currentCredential(where.deviceId) ?? null),
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useLogger(false);
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterEach(async () => {
    await app.close();
  });

  describe('participantes autorizados', () => {
    it('cada extremo recibe SU credencial, sin cache y sin nada interno', async () => {
      const { user, token } = technician();
      const { device, token: deviceToken } = enrolled();
      const session = sessionOf(user.id, device.id);

      for (const [participant, response] of [
        ['technician', await byTechnician(session.id, token)],
        ['device', await byDevice(session.id, deviceToken)],
      ] as const) {
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');

        const body = response.body as IceBody;
        expect(body).toEqual({
          iceServers: [
            { urls: ICE.stunUrls },
            {
              urls: ICE.turn!.urls,
              username: expect.stringMatching(
                new RegExp(`^\\d+:${participant}-${session.id}$`),
              ) as string,
              credential: expect.stringMatching(
                /^[A-Za-z0-9+/]{27}=$/,
              ) as string,
            },
          ],
          iceTransportPolicy: 'all',
          expiresAt: expect.any(String) as string,
          ttlSeconds: 600,
        });
        expect(new Date(body.expiresAt).toISOString()).toBe(body.expiresAt);

        for (const secret of [
          TURN_SECRET,
          USER_JWT_SECRET,
          DEVICE_JWT_SECRET,
          user.id,
          user.email,
          device.id,
          token,
          deviceToken,
        ])
          expect(response.text).not.toContain(secret);
      }
    });

    it('ACTIVE tambien; y un admin en SU sesion', async () => {
      const { user, token } = technician([ValidRoles.admin]);
      const { device, token: deviceToken } = enrolled();
      const session = sessionOf(user.id, device.id);
      session.status = RemoteSessionStatus.ACTIVE;

      await byTechnician(session.id, token).expect(200);
      await byDevice(session.id, deviceToken).expect(200);
    });

    it('no cambia la sesion', async () => {
      const { user, token } = technician();
      const session = sessionOf(user.id, enrolled().device.id);
      const before = { ...session };

      await byTechnician(session.id, token).expect(200);

      expect(session).toEqual(before);
    });
  });

  describe('autenticacion y roles', () => {
    it('sin token, o con el token de la otra identidad: 401', async () => {
      const { user, token } = technician();
      const { device, token: deviceToken } = enrolled();
      const { id } = sessionOf(user.id, device.id);

      await byTechnician(id).expect(401);
      await byDevice(id).expect(401);
      await byTechnician(id, deviceToken).expect(401);
      await byDevice(id, token).expect(401);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('token vencido: 401', async () => {
      const { user } = technician();
      const { device } = enrolled();
      const { id } = sessionOf(user.id, device.id);
      const expiresIn = -10;

      await byTechnician(
        id,
        userJwt.sign({ id: user.id, tokenVersion: 0 }, { expiresIn }),
      ).expect(401);
      await byDevice(
        id,
        deviceJwt.sign(
          {
            sub: device.id,
            tokenType: DEVICE_TOKEN_TYPE,
            credentialId: credentials[0].id,
          },
          { expiresIn },
        ),
      ).expect(401);
    });

    it.each([[[ValidRoles.user]], [[ValidRoles.sales]]])(
      'rol %p: 403 aunque la sesion fuera suya',
      async (roles) => {
        const { user, token } = technician(roles);
        const { id } = sessionOf(user.id, enrolled().device.id);

        await byTechnician(id, token).expect(403);
        expect(dataSource.transaction).not.toHaveBeenCalled();
      },
    );

    it('tecnico inactivo, o con un token de otra generacion: 401', async () => {
      const { user, token } = technician();
      const { id } = sessionOf(user.id, enrolled().device.id);

      user.isActive = false;
      await byTechnician(id, token).expect(401);

      user.isActive = true;
      user.tokenVersion = 2;
      await byTechnician(id, token).expect(401);
    });

    it('dispositivo inactivo o re-enrolado: 401; la credencial nueva si', async () => {
      const { device, token } = enrolled();
      const { id } = sessionOf(technician().user.id, device.id);

      device.isActive = false;
      await byDevice(id, token).expect(401);

      device.isActive = true;
      const renewed = issueCredential(device.id);
      await byDevice(id, token).expect(401);
      await byDevice(id, renewed).expect(200);
    });
  });

  describe('pertenencia y estado', () => {
    it('sesion de otro: 404 para tecnico, admin y dispositivo, igual que si no existiera', async () => {
      const { user } = technician();
      const { device } = enrolled();
      const foreign = sessionOf(user.id, device.id);
      const other = technician();
      const admin = technician([ValidRoles.admin, ValidRoles.tecnico]);
      const otherDevice = enrolled();

      for (const id of [foreign.id, randomUUID()])
        for (const response of [
          await byTechnician(id, other.token),
          await byTechnician(id, admin.token),
          await byDevice(id, otherDevice.token),
        ]) {
          expect(response.status).toBe(404);
          expect(response.body).toEqual({
            statusCode: 404,
            error: 'Not Found',
            message: `Remote session with id ${id} not found`,
          });
          expect(response.headers['cache-control']).toBe('no-store');
        }
    });

    it('un id de participante en la query o en el body no cambia nada', async () => {
      const { user } = technician();
      const { device } = enrolled();
      const { id } = sessionOf(user.id, device.id);
      const other = technician();

      await byTechnician(id, other.token)
        .query({ technicianId: user.id, userId: user.id })
        .expect(404);
      await byTechnician(id, other.token)
        .send({ technicianId: user.id })
        .expect(404);
      await byDevice(id, enrolled().token)
        .query({ deviceId: device.id })
        .expect(404);
    });

    it('sesion propia cerrada: 409 sin credencial', async () => {
      const { user, token } = technician();
      const { device, token: deviceToken } = enrolled();
      const session = sessionOf(user.id, device.id);
      session.status = RemoteSessionStatus.CLOSED;

      for (const response of [
        await byTechnician(session.id, token),
        await byDevice(session.id, deviceToken),
      ]) {
        expect(response.status).toBe(409);
        expect(response.body).not.toHaveProperty('iceServers');
      }
    });

    it.each(['no-es-un-uuid', 'current', 'history', '123'])(
      'id %s: 400 sin tocar la base',
      async (id) => {
        await byTechnician(id, technician().token).expect(400);
        await byDevice(id, enrolled().token).expect(400);
        expect(dataSource.transaction).not.toHaveBeenCalled();
      },
    );
  });

  describe('revocacion o cierre entre el guard y la emision', () => {
    it.each<[string, number, (user: User, session: RemoteSession) => void]>([
      ['tecnico desactivado', 401, (user) => (user.isActive = false)],
      ['token superado', 401, (user) => (user.tokenVersion += 1)],
      [
        'sesion cerrada',
        409,
        (_user, session) => (session.status = RemoteSessionStatus.CLOSED),
      ],
    ])('%s: %i', async (_title, status, change) => {
      const { user, token } = technician();
      const session = sessionOf(user.id, enrolled().device.id);
      onTransaction = () => change(user, session);

      const response = await byTechnician(session.id, token).expect(status);
      expect(response.text).not.toContain('credential');
    });

    it.each<[string, (device: Device) => void]>([
      ['dispositivo desactivado', (device) => (device.isActive = false)],
      ['re-enrolamiento', (device) => issueCredential(device.id)],
    ])('%s: 401', async (_title, change) => {
      const { device, token } = enrolled();
      const { id } = sessionOf(technician().user.id, device.id);
      onTransaction = () => change(device);

      const response = await byDevice(id, token).expect(401);
      expect(response.text).not.toContain('iceServers');
    });
  });

  it('limite: 429 con codigo para quien lo agota, no para el otro extremo', async () => {
    const { user, token } = technician();
    const { device, token: deviceToken } = enrolled();
    const { id } = sessionOf(user.id, device.id);

    for (let i = 0; i < ICE_CONFIG_RATE_LIMIT.capacity; i++)
      await byTechnician(id, token).expect(200);

    const response = await byTechnician(id, token).expect(429);
    expect(response.body).toEqual({
      statusCode: 429,
      code: ICE_CONFIG_RATE_LIMITED,
      message: 'Too many ICE configuration requests',
      error: 'Too Many Requests',
      retryAfterSeconds: expect.any(Number) as number,
    });

    await byDevice(id, deviceToken).expect(200);
  });

  it('un fallo de PostgreSQL responde 500 sin el mensaje del driver', async () => {
    const { user, token } = technician();
    const { id } = sessionOf(user.id, enrolled().device.id);
    onTransaction = () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
    };

    const response = await byTechnician(id, token).expect(500);
    expect(response.text).not.toContain('ECONNREFUSED');
  });

  it('la credencial no aparece en ningun registro de la peticion', async () => {
    const written: string[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const)
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          written.push(args.map(String).join(' '));
        });

    const { user, token } = technician();
    const { id } = sessionOf(user.id, enrolled().device.id);
    const response = await byTechnician(id, token).expect(200);
    const { username, credential } = turnOf(response.body);

    jest.restoreAllMocks();
    expect(written.join('\n')).toContain(id);
    expect(written.join('\n')).not.toContain(credential);
    expect(written.join('\n')).not.toContain(username);
  });
});
