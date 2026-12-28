import { HttpStatus, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource, IsNull, QueryFailedError, Repository } from 'typeorm';
import { User } from '../auth/entities/user.entity';
import { ValidRoles } from '../auth/interfaces/valid-roles';
import { RemoteSessionsService } from '../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../revocation/identity-revocation.service';
import { SupportRequestStatus } from '../support-requests/enums/support-request-status.enum';
import {
  CancelledSupportRequest,
  SupportRequestsService,
} from '../support-requests/support-requests.service';
import { DeviceCredentialsService } from './auth/device-credentials.service';
import {
  DEVICE_ACTIVE_ASSISTANCE,
  DEVICE_NOT_FOUND,
  DEVICE_REVOCATION_INCOMPLETE,
  DeviceActiveAssistanceException,
  DeviceNotFoundException,
  DeviceRevocationIncompleteException,
} from './device-administration.errors';
import { DeviceUpdatesNotifier } from './device-updates.notifier';
import { DevicesService } from './devices.service';
import { DeviceEnrollment } from './entities/device-enrollment.entity';
import { Device } from './entities/device.entity';
import { DevicePresenceTimestampsService } from './presence/device-presence-timestamps.service';
import { DevicePresenceService } from './presence/device-presence.service';

/**
 * Eliminacion administrativa de dispositivos (`DevicesService.remove`) y los
 * filtros de eliminados de la API administrativa, con PostgreSQL sustituido por
 * un doble en memoria: el SELECT ... FOR NO KEY UPDATE del dispositivo, los
 * UPDATE y el rollback de la transaccion.
 *
 * La barrera de revocacion es la real. Las sesiones, las solicitudes y las
 * credenciales son dobles: su SQL y sus locks se prueban contra PostgreSQL en
 * `test/admin-deletion.db-spec.ts`.
 */

const { DEVICE } = RevocableIdentityKind;

const buildDevice = (overrides: Partial<Device> = {}): Device =>
  ({
    id: randomUUID(),
    publicId: '384-729-142',
    name: 'Balanza duplicada',
    isActive: true,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as Device;

const admin = { id: randomUUID(), roles: [ValidRoles.admin] } as User;

/** El error que da PostgreSQL a un `FOR UPDATE NOWAIT` sobre una fila bloqueada. */
const lockNotAvailable = (): QueryFailedError =>
  new QueryFailedError('SELECT ... FOR UPDATE NOWAIT', [], {
    code: '55P03',
  } as unknown as Error);

describe('DevicesService (eliminacion)', () => {
  let service: DevicesService;
  let devices: Map<string, Device>;
  let locks: Array<{ id: string; mode: string | undefined }>;
  let updates: Array<{ entity: unknown; values: Record<string, unknown> }>;
  let order: string[];
  let revocation: IdentityRevocationService;
  let hasLiveSessionWithin: jest.Mock;
  let cancelOpenWithin: jest.Mock;
  let announceCancellations: jest.Mock;
  let revokeActiveCredentials: jest.Mock;
  let find: jest.Mock;
  let findOneBy: jest.Mock;
  let device: Device;

  const manager = {
    findOne: (
      _entity: unknown,
      options: { where: { id: string }; lock?: { mode: string } },
    ) => {
      locks.push({ id: options.where.id, mode: options.lock?.mode });
      const row = devices.get(options.where.id);

      return Promise.resolve(row ? ({ ...row } as Device) : null);
    },
    createQueryBuilder: () => {
      let entity: unknown;
      let values: Record<string, unknown> = {};
      let id: string | undefined;

      const builder = {
        update: (target: unknown) => {
          entity = target;
          return builder;
        },
        set: (changes: Record<string, unknown>) => {
          values = changes;
          return builder;
        },
        where: (_sql: string, params: { id?: string; deviceId?: string }) => {
          id = params.id ?? params.deviceId;
          return builder;
        },
        andWhere: () => builder,
        execute: () => {
          updates.push({ entity, values });
          if (entity === Device) Object.assign(devices.get(id!)!, values);
          return Promise.resolve({ affected: 1 });
        },
      };

      return builder;
    },
  };

  const dataSource = {
    transaction: async (run: (m: unknown) => Promise<unknown>) => {
      const snapshot = new Map(
        [...devices].map(([id, row]) => [id, { ...row } as Device]),
      );

      try {
        return await run(manager);
      } catch (error) {
        devices = snapshot;
        throw error;
      }
    },
  };

  const removal = (id = device.id) =>
    service.remove(id, admin).catch((caught: unknown) => caught);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    device = buildDevice();
    devices = new Map([[device.id, { ...device } as Device]]);
    locks = [];
    updates = [];
    order = [];

    revocation = new IdentityRevocationService();
    revocation.subscribe((kind, id) => order.push(`revoke:${kind}:${id}`));

    hasLiveSessionWithin = jest.fn(() => Promise.resolve(false));
    cancelOpenWithin = jest.fn(() => Promise.resolve([]));
    announceCancellations = jest.fn((cancelled: CancelledSupportRequest[]) =>
      order.push(`announce:${cancelled.length}`),
    );
    revokeActiveCredentials = jest.fn(() => {
      order.push('credentials');
      return Promise.resolve();
    });
    find = jest.fn(() => Promise.resolve([]));
    findOneBy = jest.fn(() => Promise.resolve(null));

    service = new DevicesService(
      { find, findOneBy } as unknown as Repository<Device>,
      { isOnline: () => false } as unknown as DevicePresenceService,
      {
        timestampsOf: () => ({
          lastConnectedAt: null,
          lastDisconnectedAt: null,
        }),
      } as unknown as DevicePresenceTimestampsService,
      dataSource as unknown as DataSource,
      { hasLiveSessionWithin } as unknown as RemoteSessionsService,
      revocation,
      {
        cancelOpenWithin,
        announceCancellations,
      } as unknown as SupportRequestsService,
      { revokeActiveCredentials } as unknown as DeviceCredentialsService,
      { notify: jest.fn() } as unknown as DeviceUpdatesNotifier,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('elimina: cancela solicitudes, revoca codigos y credencial, marca, avisa y revoca, en ese orden', async () => {
    const cancelled: CancelledSupportRequest = {
      id: randomUUID(),
      deviceId: device.id,
      technicianId: null,
      previousStatus: SupportRequestStatus.WAITING,
    };
    cancelOpenWithin.mockResolvedValue([cancelled]);
    const stamp = revocation.stamp();

    await expect(service.remove(device.id, admin)).resolves.toBeUndefined();

    expect(locks).toEqual([{ id: device.id, mode: 'for_no_key_update' }]);
    expect(hasLiveSessionWithin).toHaveBeenCalledWith(manager, {
      deviceId: device.id,
    });

    const [, , now] = cancelOpenWithin.mock.calls[0] as [
      unknown,
      unknown,
      Date,
    ];
    expect(cancelOpenWithin).toHaveBeenCalledWith(
      manager,
      { deviceId: device.id },
      now,
      { noWait: true },
    );
    expect(revokeActiveCredentials).toHaveBeenCalledWith(
      manager,
      device.id,
      now,
    );

    // Codigos pendientes y despues el dispositivo, con la misma hora.
    expect(updates).toEqual([
      { entity: DeviceEnrollment, values: { revokedAt: now } },
      { entity: Device, values: { deletedAt: now, isActive: false } },
    ]);

    const stored = devices.get(device.id)!;
    expect(stored.deletedAt).toBe(now);
    expect(stored.isActive).toBe(false);

    expect(order).toEqual([
      'credentials',
      'announce:1',
      `revoke:${DEVICE}:${device.id}`,
    ]);
    expect(announceCancellations).toHaveBeenCalledWith([cancelled]);
    expect(revocation.isAdmissible(DEVICE, device.id, stamp)).toBe(false);
  });

  it('con una asistencia viva: 409 DEVICE_ACTIVE_ASSISTANCE y nada cambia', async () => {
    hasLiveSessionWithin.mockResolvedValue(true);

    const error = await removal();

    expect(error).toBeInstanceOf(DeviceActiveAssistanceException);
    expect((error as DeviceActiveAssistanceException).getStatus()).toBe(
      HttpStatus.CONFLICT,
    );
    expect((error as DeviceActiveAssistanceException).getResponse()).toEqual({
      statusCode: 409,
      code: DEVICE_ACTIVE_ASSISTANCE,
      message:
        'The device has a remote assistance in progress; end it before deleting the device',
      error: 'Conflict',
    });
    expect(cancelOpenWithin).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(devices.get(device.id)).toEqual(device);
    expect(order).toEqual([]);
  });

  it('una solicitud bloqueada por otra transaccion (NOWAIT): tambien 409 DEVICE_ACTIVE_ASSISTANCE', async () => {
    cancelOpenWithin.mockRejectedValue(lockNotAvailable());

    await expect(removal()).resolves.toBeInstanceOf(
      DeviceActiveAssistanceException,
    );

    expect(updates).toEqual([]);
    expect(revokeActiveCredentials).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('cualquier otro fallo de la base sale tal cual y deshace todo', async () => {
    const failure = new QueryFailedError('UPDATE', [], {
      code: '57014',
    } as unknown as Error);
    revokeActiveCredentials.mockRejectedValue(failure);
    const stamp = revocation.stamp();

    await expect(removal()).resolves.toBe(failure);

    expect(devices.get(device.id)).toEqual(device);
    expect(announceCancellations).not.toHaveBeenCalled();
    expect(revocation.isAdmissible(DEVICE, device.id, stamp)).toBe(true);
  });

  it('inexistente: 404 DEVICE_NOT_FOUND', async () => {
    const error = await removal(randomUUID());

    expect(error).toBeInstanceOf(DeviceNotFoundException);
    expect((error as DeviceNotFoundException).getResponse()).toEqual({
      statusCode: 404,
      code: DEVICE_NOT_FOUND,
      message: 'Device not found',
      error: 'Not Found',
    });
    expect(order).toEqual([]);
  });

  it('ya eliminado: no escribe nada, repite la barrera y responde 404', async () => {
    Object.assign(devices.get(device.id)!, {
      deletedAt: new Date(),
      isActive: false,
    });

    await expect(removal()).resolves.toBeInstanceOf(DeviceNotFoundException);

    expect(hasLiveSessionWithin).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(order).toEqual([`revoke:${DEVICE}:${device.id}`]);
  });

  it('fallo de la barrera tras el commit: 500 DEVICE_REVOCATION_INCOMPLETE; repetir la reaplica y responde 404', async () => {
    let failing = true;
    revocation.subscribe(() => {
      if (failing) throw new Error('no se pudieron cerrar los sockets');
    });

    const error = await removal();

    expect(error).toBeInstanceOf(DeviceRevocationIncompleteException);
    expect(
      (error as DeviceRevocationIncompleteException).getResponse(),
    ).toEqual(expect.objectContaining({ code: DEVICE_REVOCATION_INCOMPLETE }));
    expect(devices.get(device.id)!.deletedAt).toBeInstanceOf(Date);

    failing = false;
    await expect(removal()).resolves.toBeInstanceOf(DeviceNotFoundException);
    expect(updates).toHaveLength(2);
  });

  it('al logger solo llegan ids', async () => {
    await service.remove(device.id, admin);

    const output = (
      Logger.prototype.warn as unknown as jest.Mock<unknown, unknown[]>
    ).mock.calls
      .flat()
      .map(String)
      .join('\n');

    expect(output).toContain(
      `Device ${device.id} deleted by admin ${admin.id}`,
    );
    expect(output).not.toContain(device.publicId);
    expect(output).not.toContain(device.name!);
  });

  describe('para la API administrativa un eliminado no existe', () => {
    it('GET /devices filtra los eliminados en la consulta', async () => {
      await service.findAll();

      expect(find).toHaveBeenCalledWith({
        where: { deletedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
    });

    it('GET /devices/:id (y la generacion de codigos) lo busca entre los no eliminados', async () => {
      await expect(service.findEntity(device.id)).rejects.toBeInstanceOf(
        DeviceNotFoundException,
      );

      expect(findOneBy).toHaveBeenCalledWith({
        id: device.id,
        deletedAt: IsNull(),
      });
    });

    it('PATCH /devices/:id sobre un eliminado: 404, ni siquiera para reactivarlo', async () => {
      Object.assign(devices.get(device.id)!, {
        deletedAt: new Date(),
        isActive: false,
      });

      await expect(
        service.update(device.id, { isActive: true }),
      ).rejects.toBeInstanceOf(DeviceNotFoundException);

      expect(devices.get(device.id)!.isActive).toBe(false);
      expect(updates).toEqual([]);
    });
  });
});
