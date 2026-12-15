import { Logger } from '@nestjs/common';
import { createHmac } from 'crypto';
import { DataSource, EntityManager, FindOneOptions } from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import { IceConfig } from '../../config/ice.config';
import { DeviceCredential } from '../../devices/entities/device-credential.entity';
import { Device } from '../../devices/entities/device.entity';
import { DevicePresenceService } from '../../devices/presence/device-presence.service';
import { DeviceRealtimeService } from '../../devices/realtime/device-realtime.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import { TechnicianRealtimeService } from '../../signaling/realtime/technician-realtime.service';
import { RemoteSession } from '../entities/remote-session.entity';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';
import { RemoteSessionsService } from '../remote-sessions.service';
import {
  ICE_CONFIG_RATE_LIMIT,
  ICE_CONFIG_RATE_LIMITED,
} from './ice-config-rate-limit';
import { IceConfigService } from './ice-config.service';

const SECRET = 'service-spec-turn-secret-0123456789';
const SESSION = '3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10';
const TECHNICIAN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const DEVICE = '550e8400-e29b-41d4-a716-446655440000';
const CREDENTIAL = '0b0f7f0a-5a5d-4f0e-8a53-0f2f3c0f7a11';

const STUN = 'stun:turn.example.net:3478';
const TURN = [
  'turn:turn.example.net:3478?transport=udp',
  'turns:turn.example.net:443?transport=tcp',
];

const WITH_TURN: IceConfig = {
  stunUrls: [STUN],
  turn: { urls: TURN, authSecret: SECRET, credentialTtlSeconds: 600 },
};

const REQUESTING_DEVICE = { deviceId: DEVICE, credentialId: CREDENTIAL };

describe('IceConfigService', () => {
  /** Lo que hay en PostgreSQL. */
  let user: User | null;
  let device: Device | null;
  let credentialIsCurrent: boolean;
  let session: RemoteSession | null;

  /** Cada lectura de la transaccion, en orden. */
  let steps: string[];
  /** Se ejecuta justo antes de confirmar la transaccion. */
  let beforeCommit: () => void;

  let revocation: IdentityRevocationService;
  let logs: string[];

  const requester = () =>
    ({ id: TECHNICIAN, isActive: true, tokenVersion: 0 }) as User;

  const manager = {
    findOne: jest.fn(
      (entity: unknown, options: FindOneOptions<RemoteSession>) => {
        const name = (entity as { name: string }).name;
        const where = options.where as Record<string, string>;
        const lock = (options.lock as { mode: string } | undefined)?.mode;
        steps.push(`${name}:${lock}`);

        const row: Record<string, unknown> | null =
          entity === User
            ? (user as Record<string, unknown> | null)
            : entity === Device
              ? (device as Record<string, unknown> | null)
              : (session as Record<string, unknown> | null);

        return Promise.resolve(
          row && Object.entries(where).every(([k, v]) => row[k] === v)
            ? row
            : null,
        );
      },
    ),
    existsBy: jest.fn((entity: unknown, where: Record<string, unknown>) => {
      steps.push(`${(entity as { name: string }).name}:exists`);
      return Promise.resolve(
        entity === DeviceCredential &&
          where.id === CREDENTIAL &&
          where.deviceId === DEVICE &&
          credentialIsCurrent,
      );
    }),
  };

  const dataSource = {
    transaction: jest.fn(
      async (work: (m: EntityManager) => Promise<unknown>) => {
        const result = await work(manager as unknown as EntityManager);
        beforeCommit();
        return result;
      },
    ),
  };

  const build = (config: IceConfig = WITH_TURN) =>
    new IceConfigService(
      config,
      dataSource as unknown as DataSource,
      new RemoteSessionsService(
        null as never,
        dataSource as unknown as DataSource,
        {} as DevicePresenceService,
        {} as DeviceRealtimeService,
        {} as TechnicianRealtimeService,
      ),
      revocation,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    steps = [];
    beforeCommit = () => undefined;
    revocation = new IdentityRevocationService();

    user = {
      id: TECHNICIAN,
      isActive: true,
      tokenVersion: 0,
      roles: [ValidRoles.tecnico],
    } as User;
    device = { id: DEVICE, isActive: true } as Device;
    credentialIsCurrent = true;
    session = {
      id: SESSION,
      deviceId: DEVICE,
      technicianId: TECHNICIAN,
      status: RemoteSessionStatus.CONNECTING,
    } as RemoteSession;

    logs = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(' '));
        });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('respuesta', () => {
    it('sin ningun servidor: iceServers vacio y nada que venza', async () => {
      await expect(
        build({ stunUrls: [], turn: null }).forTechnician(SESSION, requester()),
      ).resolves.toEqual({
        iceServers: [],
        iceTransportPolicy: 'all',
        expiresAt: null,
        ttlSeconds: null,
      });
    });

    it('solo STUN: sin username ni credential', async () => {
      const response = await build({
        stunUrls: [STUN],
        turn: null,
      }).forDevice(SESSION, REQUESTING_DEVICE);

      expect(response).toEqual({
        iceServers: [{ urls: [STUN] }],
        iceTransportPolicy: 'all',
        expiresAt: null,
        ttlSeconds: null,
      });
      expect(Object.keys(response.iceServers[0])).toEqual(['urls']);
    });

    it('STUN + TURN: credencial del participante, firmada con el secreto', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-15T13:40:00.250Z') });

      for (const [participant, response] of [
        ['technician', await build().forTechnician(SESSION, requester())],
        ['device', await build().forDevice(SESSION, REQUESTING_DEVICE)],
      ] as const) {
        const username = `1797342600:${participant}-${SESSION}`;

        expect(response).toEqual({
          iceServers: [
            { urls: [STUN] },
            {
              urls: TURN,
              username,
              credential: createHmac('sha1', SECRET)
                .update(username)
                .digest('base64'),
            },
          ],
          iceTransportPolicy: 'all',
          expiresAt: new Date('2026-12-15T13:50:00.000Z'),
          ttlSeconds: 600,
        });
      }
    });

    it('TURN sin STUN: un unico servidor', async () => {
      const { iceServers } = await build({
        ...WITH_TURN,
        stunUrls: [],
      }).forTechnician(SESSION, requester());

      expect(iceServers).toHaveLength(1);
      expect(iceServers[0].urls).toEqual(TURN);
    });

    it('modificar una respuesta no altera la configuracion', async () => {
      const service = build();
      const first = await service.forTechnician(SESSION, requester());
      first.iceServers[0].urls.push('stun:otro.example.net');
      first.iceServers[1].urls.length = 0;

      const second = await service.forTechnician(SESSION, requester());
      expect(second.iceServers.map(({ urls }) => urls)).toEqual([[STUN], TURN]);
    });

    it('renovar con la sesion viva: otra credencial que vence mas tarde', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-15T13:40:00.000Z') });
      const service = build();
      const first = await service.forDevice(SESSION, REQUESTING_DEVICE);

      session!.status = RemoteSessionStatus.ACTIVE;
      jest.setSystemTime(new Date('2026-12-15T13:49:00.000Z'));
      const renewed = await service.forDevice(SESSION, REQUESTING_DEVICE);

      expect(renewed.iceServers[1].username).not.toBe(
        first.iceServers[1].username,
      );
      expect(renewed.iceServers[1].credential).not.toBe(
        first.iceServers[1].credential,
      );
      expect(renewed.expiresAt!.getTime()).toBeGreaterThan(
        first.expiresAt!.getTime(),
      );
    });
  });

  describe('autoridad al emitir', () => {
    it('tecnico: bloquea el usuario y despues la sesion, con FOR SHARE', async () => {
      await build().forTechnician(SESSION, requester());

      expect(steps).toEqual([
        'User:pessimistic_read',
        'RemoteSession:pessimistic_read',
      ]);
    });

    it('dispositivo: fila, credencial en una consulta POSTERIOR al lock y sesion', async () => {
      await build().forDevice(SESSION, REQUESTING_DEVICE);

      expect(steps).toEqual([
        'Device:pessimistic_read',
        'DeviceCredential:exists',
        'RemoteSession:pessimistic_read',
      ]);
    });

    it('la pertenencia viaja en el WHERE de la sesion', async () => {
      const service = build();
      await service.forTechnician(SESSION, requester());
      await service.forDevice(SESSION, REQUESTING_DEVICE);

      const wheres = manager.findOne.mock.calls
        .filter(([entity]) => entity === RemoteSession)
        .map(([, options]) => options.where);

      expect(wheres).toEqual([
        { id: SESSION, technicianId: TECHNICIAN },
        { id: SESSION, deviceId: DEVICE },
      ]);
    });

    it.each([RemoteSessionStatus.CONNECTING, RemoteSessionStatus.ACTIVE])(
      'sesion %s: se emite',
      async (status) => {
        session!.status = status;

        await expect(
          build().forTechnician(SESSION, requester()),
        ).resolves.toHaveProperty('ttlSeconds', 600);
        await expect(
          build().forDevice(SESSION, REQUESTING_DEVICE),
        ).resolves.toHaveProperty('ttlSeconds', 600);
      },
    );

    it('sesion CLOSED: 409 para los dos', async () => {
      session!.status = RemoteSessionStatus.CLOSED;

      await expect(
        build().forTechnician(SESSION, requester()),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        build().forDevice(SESSION, REQUESTING_DEVICE),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('sesion inexistente o ajena: el mismo 404', async () => {
      const errors: unknown[] = [];
      const collect = (promise: Promise<unknown>) =>
        promise.catch((error: { getResponse(): unknown }) =>
          errors.push(error.getResponse()),
        );

      session!.technicianId = 'otro-tecnico';
      session!.deviceId = 'otro-dispositivo';
      await collect(build().forTechnician(SESSION, requester()));
      await collect(build().forDevice(SESSION, REQUESTING_DEVICE));

      session = null;
      await collect(build().forTechnician(SESSION, requester()));
      await collect(build().forDevice(SESSION, REQUESTING_DEVICE));

      expect(errors).toHaveLength(4);
      for (const error of errors)
        expect(error).toEqual({
          statusCode: 404,
          error: 'Not Found',
          message: `Remote session with id ${SESSION} not found`,
        });
    });

    it.each<[string, () => void]>([
      ['inactivo', () => (user!.isActive = false)],
      ['con otra generacion de token', () => (user!.tokenVersion = 2)],
      ['borrado', () => (user = null)],
    ])(
      'tecnico %s desde que paso el guard: 401 sin mirar la sesion',
      async (_title, change) => {
        change();

        await expect(
          build().forTechnician(SESSION, requester()),
        ).rejects.toMatchObject({ status: 401 });
        expect(steps).toEqual(['User:pessimistic_read']);
      },
    );

    it.each<[string, () => void]>([
      ['inactivo', () => (device!.isActive = false)],
      ['borrado', () => (device = null)],
      ['re-enrolado', () => (credentialIsCurrent = false)],
    ])(
      'dispositivo %s desde que paso el guard: 401 sin mirar la sesion',
      async (_title, change) => {
        change();

        await expect(
          build().forDevice(SESSION, REQUESTING_DEVICE),
        ).rejects.toMatchObject({ status: 401 });
        expect(steps).not.toContain('RemoteSession:pessimistic_read');
      },
    );

    it('revocado en este proceso mientras la transaccion terminaba: la barrera lo rechaza', async () => {
      beforeCommit = () =>
        revocation.revoke(RevocableIdentityKind.TECHNICIAN, TECHNICIAN);
      await expect(
        build().forTechnician(SESSION, requester()),
      ).rejects.toMatchObject({ status: 401 });

      beforeCommit = () =>
        revocation.revoke(RevocableIdentityKind.DEVICE, DEVICE);
      await expect(
        build().forDevice(SESSION, REQUESTING_DEVICE),
      ).rejects.toMatchObject({ status: 401 });
    });

    it('la revocacion de otra identidad, o una anterior, no afecta', async () => {
      revocation.revoke(RevocableIdentityKind.TECHNICIAN, TECHNICIAN);
      beforeCommit = () => {
        revocation.revoke(RevocableIdentityKind.TECHNICIAN, 'otro');
        revocation.revoke(RevocableIdentityKind.DEVICE, TECHNICIAN);
      };

      await expect(
        build().forTechnician(SESSION, requester()),
      ).resolves.toHaveProperty('ttlSeconds', 600);
    });

    it('PostgreSQL falla: el error sale tal cual y no se emite nada', async () => {
      const failure = new Error('connect ECONNREFUSED');
      dataSource.transaction.mockRejectedValueOnce(failure);

      await expect(build().forTechnician(SESSION, requester())).rejects.toBe(
        failure,
      );
      expect(logs.join('\n')).not.toContain('issued');
    });
  });

  describe('limite por participante', () => {
    const { capacity, refillIntervalMs } = ICE_CONFIG_RATE_LIMIT;

    it('valores documentados', () => {
      expect(ICE_CONFIG_RATE_LIMIT).toEqual({
        capacity: 20,
        refillIntervalMs: 3_000,
      });
    });

    it('agotado: 429 con codigo y espera, sin abrir transaccion; se recupera solo', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-15T13:40:00.000Z') });
      const service = build();

      for (let i = 0; i < capacity; i++)
        await service.forTechnician(SESSION, requester());
      dataSource.transaction.mockClear();

      await expect(
        service.forTechnician(SESSION, requester()),
      ).rejects.toMatchObject({
        status: 429,
        response: {
          statusCode: 429,
          code: ICE_CONFIG_RATE_LIMITED,
          message: 'Too many ICE configuration requests',
          error: 'Too Many Requests',
          retryAfterSeconds: 3,
        },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();

      jest.advanceTimersByTime(refillIntervalMs);
      await expect(
        service.forTechnician(SESSION, requester()),
      ).resolves.toHaveProperty('ttlSeconds');
    });

    it('cada extremo tiene su cuenta', async () => {
      jest.useFakeTimers();
      const service = build();

      for (let i = 0; i < capacity; i++)
        await service.forTechnician(SESSION, requester());

      await expect(
        service.forTechnician(SESSION, requester()),
      ).rejects.toMatchObject({ status: 429 });
      await expect(
        service.forDevice(SESSION, REQUESTING_DEVICE),
      ).resolves.toHaveProperty('ttlSeconds');
    });

    it('probar sesiones al azar tambien consume', async () => {
      jest.useFakeTimers();
      const service = build();
      session = null;

      for (let i = 0; i < capacity; i++)
        await expect(
          service.forTechnician(`sesion-${i}`, requester()),
        ).rejects.toMatchObject({ status: 404 });

      await expect(
        service.forTechnician('sesion-x', requester()),
      ).rejects.toMatchObject({ status: 429 });
    });

    it('tolera el calendario de recuperacion de la consola repetido sin parar', async () => {
      jest.useFakeTimers();
      const service = build();

      // 0, 5, 15 y 30 s, reiniciado diez veces seguidas.
      for (let round = 0; round < 10; round++)
        for (const wait of [0, 5_000, 10_000, 15_000]) {
          jest.advanceTimersByTime(wait);
          await service.forTechnician(SESSION, requester());
        }
    });
  });

  describe('registros', () => {
    it('ni el secreto, ni el username, ni la credencial', async () => {
      const service = build();
      service.onModuleInit();

      const responses = [
        await service.forTechnician(SESSION, requester()),
        await service.forDevice(SESSION, REQUESTING_DEVICE),
      ];
      session = null;
      await service.forTechnician(SESSION, requester()).catch(() => undefined);

      const output = logs.join('\n');
      expect(output).toContain('1 STUN URL(s), 2 TURN URL(s)');
      expect(output).toContain(`issued to the device of remote session`);
      expect(output).not.toContain(SECRET);
      for (const { iceServers } of responses) {
        expect(output).not.toContain(iceServers[1].credential);
        expect(output).not.toContain(iceServers[1].username);
      }
    });

    it('al arrancar sin TURN lo dice', () => {
      build({ stunUrls: [], turn: null }).onModuleInit();

      expect(logs).toEqual(['ICE configuration: 0 STUN URL(s), TURN disabled']);
    });
  });
});
