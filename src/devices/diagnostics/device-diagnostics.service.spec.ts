import {
  BadRequestException,
  HttpException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource, FindOperator, QueryFailedError } from 'typeorm';
import { DeviceCredential } from '../entities/device-credential.entity';
import { Device } from '../entities/device.entity';
import { DEVICE_DIAGNOSTICS_RATE_LIMITED } from './device-diagnostics-rate-limiter';
import {
  DeviceDiagnosticsService,
  DiagnosticsPublisher,
} from './device-diagnostics.service';
import { DeviceDiagnosticsDto } from './dto/device-diagnostics.dto';
import { PublishDeviceDiagnosticsDto } from './dto/publish-device-diagnostics.dto';

/**
 * Logica de `DeviceDiagnosticsService` con PostgreSQL sustituido por un
 * almacen en memoria que registra cada paso de la transaccion: el lock, la
 * relectura de la credencial y el `UPDATE` condicionado.
 *
 * Lo que solo PostgreSQL puede probar (el lock real frente a una revocacion
 * concurrente, el condicional del `UPDATE`, la instantanea de cada sentencia)
 * esta en `test/device-diagnostics.db-spec.ts`.
 */

const T0 = new Date('2026-12-11T13:45:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');
const UPDATED_AT = new Date('2026-02-02T00:00:00.000Z');

/** Paso registrado de la transaccion. */
type Step =
  | { op: 'lock'; deviceId: string; mode: string | undefined }
  | { op: 'credential'; where: Record<string, unknown> }
  | {
      op: 'update';
      values: Record<string, unknown>;
      where: string;
      andWhere: string;
      parameters: Record<string, unknown>;
    }
  | { op: 'reread'; deviceId: string };

const buildDevice = (overrides: Partial<Device> = {}): Device => ({
  id: randomUUID(),
  publicId: '384-729-142',
  name: 'Tablet Recepcion',
  alias: null,
  manufacturer: 'Lenovo',
  model: 'TB-X505F',
  androidVersion: '10',
  appVersion: '1.0.0',
  isActive: true,
  lastConnectedAt: at(-60_000),
  lastDisconnectedAt: null,
  diagnosticsAppVersion: null,
  diagnosticsAppBuildNumber: null,
  diagnosticsBatteryLevel: null,
  diagnosticsIsCharging: null,
  diagnosticsReportedAt: null,
  deletedAt: null,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  ...overrides,
});

describe('DeviceDiagnosticsService', () => {
  let devices: Map<string, Device>;
  let credentials: DeviceCredential[];
  let steps: Step[];
  let transactions: number;
  let failWith: Error | null;
  /** Filas afectadas que devuelve el `UPDATE`, si se fuerza. */
  let forcedAffected: number | null;
  let service: DeviceDiagnosticsService;

  const manager = {
    findOne: jest.fn(
      (
        entity: unknown,
        options: { where: { id: string }; lock?: { mode: string } },
      ) => {
        expect(entity).toBe(Device);
        steps.push({
          op: 'lock',
          deviceId: options.where.id,
          mode: options.lock?.mode,
        });
        const device = devices.get(options.where.id);
        return Promise.resolve(device ? { ...device } : null);
      },
    ),
    existsBy: jest.fn((entity: unknown, where: Record<string, unknown>) => {
      expect(entity).toBe(DeviceCredential);
      steps.push({ op: 'credential', where });
      // El servicio solo acepta la credencial vigente.
      expect(where.revokedAt).toBeInstanceOf(FindOperator);
      return Promise.resolve(
        credentials.some(
          (c) =>
            c.id === where.id &&
            c.deviceId === where.deviceId &&
            c.revokedAt === null,
        ),
      );
    }),
    findOneByOrFail: jest.fn((entity: unknown, where: { id: string }) => {
      expect(entity).toBe(Device);
      steps.push({ op: 'reread', deviceId: where.id });
      return Promise.resolve({ ...devices.get(where.id)! });
    }),
    createQueryBuilder: jest.fn(() => {
      const pending = {
        values: {} as Record<string, unknown>,
        where: '',
        andWhere: '',
        parameters: {} as Record<string, unknown>,
      };

      const builder = {
        update: (entity: unknown) => {
          expect(entity).toBe(Device);
          return builder;
        },
        set: (values: Record<string, unknown>) => {
          pending.values = values;
          return builder;
        },
        where: (sql: string, parameters: Record<string, unknown>) => {
          pending.where = sql;
          Object.assign(pending.parameters, parameters);
          return builder;
        },
        andWhere: (sql: string, parameters: Record<string, unknown>) => {
          pending.andWhere = sql;
          Object.assign(pending.parameters, parameters);
          return builder;
        },
        execute: () => {
          steps.push({ op: 'update', ...pending });

          const device = devices.get(pending.parameters.deviceId as string);
          const receivedAt = pending.parameters.receivedAt as Date;
          const applies =
            !!device &&
            (device.diagnosticsReportedAt === null ||
              device.diagnosticsReportedAt.getTime() <= receivedAt.getTime());

          if (forcedAffected !== null)
            return Promise.resolve({ affected: forcedAffected });

          if (device && applies)
            for (const [key, value] of Object.entries(pending.values))
              if (typeof value !== 'function')
                (device as unknown as Record<string, unknown>)[key] = value;

          return Promise.resolve({ affected: applies ? 1 : 0 });
        },
      };

      return builder;
    }),
  };

  const dataSource = {
    transaction: jest.fn(
      async (work: (m: typeof manager) => Promise<unknown>) => {
        transactions += 1;
        if (failWith) throw failWith;
        return work(manager);
      },
    ),
  };

  /** Dispositivo con credencial vigente; devuelve quien publica. */
  const enroll = (
    overrides: Partial<Device> = {},
  ): { device: Device; publisher: DiagnosticsPublisher } => {
    const device = buildDevice(overrides);
    const credentialId = randomUUID();

    devices.set(device.id, device);
    credentials.push({
      id: credentialId,
      deviceId: device.id,
      revokedAt: null,
    } as DeviceCredential);

    return { device, publisher: { deviceId: device.id, credentialId } };
  };

  const updates = () =>
    steps.filter(
      (s): s is Extract<Step, { op: 'update' }> => s.op === 'update',
    );

  const FULL: PublishDeviceDiagnosticsDto = {
    appVersion: '1.4.0',
    appBuildNumber: '42',
    batteryLevel: 78,
    isCharging: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    devices = new Map();
    credentials = [];
    steps = [];
    transactions = 0;
    failWith = null;
    forcedAffected = null;
    service = new DeviceDiagnosticsService(dataSource as unknown as DataSource);
  });

  describe('publicacion valida', () => {
    it('bloquea la fila, revalida la credencial y escribe: en ese orden', async () => {
      const { device, publisher } = enroll();

      const response = await service.publish(publisher, FULL, T0);

      expect(steps.map((s) => s.op)).toEqual(['lock', 'credential', 'update']);
      expect(steps[0]).toEqual({
        op: 'lock',
        deviceId: device.id,
        mode: 'for_no_key_update',
      });
      expect(steps[1]).toEqual({
        op: 'credential',
        where: {
          id: publisher.credentialId,
          deviceId: device.id,
          revokedAt: expect.any(FindOperator) as FindOperator<null>,
        },
      });

      expect(response).toEqual({
        applied: true,
        diagnostics: {
          appVersion: '1.4.0',
          appBuildNumber: '42',
          batteryLevel: 78,
          isCharging: true,
          reportedAt: T0,
        },
      });
    });

    it('UPDATE condicionado: solo el dispositivo del token y sin pisar uno mas reciente', async () => {
      const { device, publisher } = enroll();

      await service.publish(publisher, FULL, T0);

      const [update] = updates();
      expect(update.where).toBe('id = :deviceId');
      expect(update.andWhere).toBe(
        '("diagnosticsReportedAt" IS NULL OR "diagnosticsReportedAt" <= :receivedAt)',
      );
      expect(update.parameters).toEqual({
        deviceId: device.id,
        receivedAt: T0,
      });
    });

    it('solo columnas de diagnostico; updatedAt se reasigna a si mismo', async () => {
      const { publisher } = enroll();

      await service.publish(publisher, FULL, T0);

      const { values } = updates()[0];
      const { updatedAt, ...columns } = values;

      expect(columns).toEqual({
        diagnosticsAppVersion: '1.4.0',
        diagnosticsAppBuildNumber: '42',
        diagnosticsBatteryLevel: 78,
        diagnosticsIsCharging: true,
        diagnosticsReportedAt: T0,
      });
      expect(typeof updatedAt).toBe('function');
      expect((updatedAt as () => string)()).toBe('"updatedAt"');
    });

    it('sin efectos laterales: ni presencia, ni isActive, ni otras columnas', async () => {
      const { device, publisher } = enroll({
        lastConnectedAt: at(-5_000),
        lastDisconnectedAt: at(-1_000),
      });

      await service.publish(publisher, FULL, T0);

      const stored = devices.get(device.id)!;
      expect(stored).toEqual({
        ...device,
        diagnosticsAppVersion: '1.4.0',
        diagnosticsAppBuildNumber: '42',
        diagnosticsBatteryLevel: 78,
        diagnosticsIsCharging: true,
        diagnosticsReportedAt: T0,
      });
      expect(stored.updatedAt).toBe(UPDATED_AT);
      // Una sola transaccion y un solo UPDATE, sobre `devices`.
      expect(transactions).toBe(1);
      expect(updates()).toHaveLength(1);
    });

    it('hora del servidor: por defecto, el instante en que se procesa', async () => {
      const { publisher } = enroll();
      const before = Date.now();

      const response = await service.publish(publisher, { batteryLevel: 10 });

      const reportedAt = response.diagnostics.reportedAt.getTime();
      expect(reportedAt).toBeGreaterThanOrEqual(before);
      expect(reportedAt).toBeLessThanOrEqual(Date.now());
      expect(updates()[0].parameters.receivedAt).toEqual(
        response.diagnostics.reportedAt,
      );
    });
  });

  describe('campos omitidos, null y actualizacion parcial', () => {
    it('campo omitido: no entra en el UPDATE y se conserva lo guardado', async () => {
      const { device, publisher } = enroll({
        diagnosticsAppVersion: '1.3.0',
        diagnosticsAppBuildNumber: '41',
        diagnosticsBatteryLevel: 90,
        diagnosticsIsCharging: false,
        diagnosticsReportedAt: at(-60_000),
      });

      const response = await service.publish(
        publisher,
        { batteryLevel: 77 },
        T0,
      );

      expect(updates()[0].values).toEqual({
        diagnosticsBatteryLevel: 77,
        diagnosticsReportedAt: T0,
        updatedAt: expect.any(Function) as () => string,
      });
      expect(response).toEqual({
        applied: true,
        diagnostics: {
          appVersion: '1.3.0',
          appBuildNumber: '41',
          batteryLevel: 77,
          isCharging: false,
          reportedAt: T0,
        },
      });
      expect(devices.get(device.id)!.diagnosticsAppVersion).toBe('1.3.0');
    });

    it('campo null: igual que omitido, NUNCA borra el valor anterior', async () => {
      const { publisher } = enroll({
        diagnosticsAppVersion: '1.3.0',
        diagnosticsBatteryLevel: 90,
        diagnosticsReportedAt: at(-60_000),
      });

      const response = await service.publish(
        publisher,
        { appVersion: null, batteryLevel: null, isCharging: true },
        T0,
      );

      expect(Object.keys(updates()[0].values).sort()).toEqual(
        ['diagnosticsIsCharging', 'diagnosticsReportedAt', 'updatedAt'].sort(),
      );
      expect(response.diagnostics).toEqual(
        expect.objectContaining({
          appVersion: '1.3.0',
          batteryLevel: 90,
          isCharging: true,
        }),
      );
    });

    it('false y 0 son lecturas validas, no ausencia', async () => {
      const { publisher } = enroll({
        diagnosticsBatteryLevel: 50,
        diagnosticsIsCharging: true,
        diagnosticsReportedAt: at(-60_000),
      });

      const response = await service.publish(
        publisher,
        { batteryLevel: 0, isCharging: false },
        T0,
      );

      expect(response.diagnostics).toEqual(
        expect.objectContaining({ batteryLevel: 0, isCharging: false }),
      );
    });

    it('primera publicacion parcial: los datos nunca informados quedan null', async () => {
      const { publisher } = enroll();

      const response = await service.publish(
        publisher,
        { batteryLevel: 100 },
        T0,
      );

      expect(response.diagnostics).toEqual({
        appVersion: null,
        appBuildNumber: null,
        batteryLevel: 100,
        isCharging: null,
        reportedAt: T0,
      });
    });

    it.each([
      ['body vacio', {}],
      [
        'todo null',
        {
          appVersion: null,
          appBuildNumber: null,
          batteryLevel: null,
          isCharging: null,
        },
      ],
    ])('%s: 400, sin transaccion y sin gastar fichas', async (_title, dto) => {
      const { publisher } = enroll();

      await expect(service.publish(publisher, dto, T0)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(transactions).toBe(0);

      // Las 10 fichas siguen ahi.
      for (let i = 0; i < 10; i++)
        await service.publish(publisher, { batteryLevel: i }, at(i));
    });
  });

  describe('autorizacion en el momento de escribir', () => {
    it('dispositivo desactivado tras pasar el guard: 401 y nada escrito', async () => {
      const { device, publisher } = enroll();
      devices.get(device.id)!.isActive = false;

      const error = await service
        .publish(publisher, FULL, T0)
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect((error as HttpException).message).toBe(
        'Device is inactive, talk with an admin',
      );
      expect(steps.map((s) => s.op)).toEqual(['lock']);
      expect(devices.get(device.id)!.diagnosticsReportedAt).toBeNull();
    });

    it('credencial revocada (re-enrolamiento) tras pasar el guard: 401 y nada escrito', async () => {
      const { device, publisher } = enroll();
      // Re-enrolamiento: la credencial del token queda revocada y hay otra.
      credentials[0].revokedAt = at(-1);
      credentials.push({
        id: randomUUID(),
        deviceId: device.id,
        revokedAt: null,
      } as DeviceCredential);

      const error = await service
        .publish(publisher, FULL, T0)
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect((error as HttpException).message).toBe('Token not valid');
      expect(steps.map((s) => s.op)).toEqual(['lock', 'credential']);
      expect(updates()).toHaveLength(0);
    });

    it('la credencial de OTRO dispositivo no autoriza a escribir en este', async () => {
      const { publisher: other } = enroll();
      const { device } = enroll();

      await expect(
        service.publish(
          { deviceId: device.id, credentialId: other.credentialId },
          FULL,
          T0,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(updates()).toHaveLength(0);
    });

    it('dispositivo que ya no existe: 401', async () => {
      await expect(
        service.publish(
          { deviceId: randomUUID(), credentialId: randomUUID() },
          FULL,
          T0,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('orden de llegada', () => {
    it('una peticion recibida ANTES que lo guardado no escribe nada: applied false', async () => {
      const { device, publisher } = enroll({
        diagnosticsAppVersion: '1.5.0',
        diagnosticsBatteryLevel: 40,
        diagnosticsReportedAt: at(5_000),
      });

      const response = await service.publish(
        publisher,
        { appVersion: '1.4.0', batteryLevel: 99, isCharging: true },
        T0,
      );

      expect(updates()).toHaveLength(0);
      expect(response).toEqual({
        applied: false,
        diagnostics: {
          appVersion: '1.5.0',
          appBuildNumber: null,
          batteryLevel: 40,
          isCharging: null,
          reportedAt: at(5_000),
        },
      });
      expect(devices.get(device.id)!.diagnosticsIsCharging).toBeNull();
    });

    it('publicacion repetida identica: se aplica y adelanta reportedAt', async () => {
      const { device, publisher } = enroll();

      const first = await service.publish(publisher, FULL, T0);
      const second = await service.publish(publisher, FULL, at(30_000));

      expect(first.applied).toBe(true);
      expect(second).toEqual({
        applied: true,
        diagnostics: { ...first.diagnostics, reportedAt: at(30_000) },
      });
      expect(devices.get(device.id)!.diagnosticsReportedAt).toEqual(at(30_000));
    });

    it('mismo milisegundo que lo guardado: se aplica (no se puede ordenar)', async () => {
      const { publisher } = enroll({
        diagnosticsBatteryLevel: 10,
        diagnosticsReportedAt: T0,
      });

      const response = await service.publish(
        publisher,
        { batteryLevel: 11 },
        T0,
      );

      expect(response.applied).toBe(true);
      expect(response.diagnostics.batteryLevel).toBe(11);
    });

    it('si el UPDATE condicionado no afecta la fila, responde lo guardado', async () => {
      const { device, publisher } = enroll({
        diagnosticsBatteryLevel: 10,
        diagnosticsReportedAt: at(-1_000),
      });
      forcedAffected = 0;

      const response = await service.publish(
        publisher,
        { batteryLevel: 99 },
        T0,
      );

      expect(steps.map((s) => s.op)).toEqual([
        'lock',
        'credential',
        'update',
        'reread',
      ]);
      expect(response).toEqual({
        applied: false,
        diagnostics: expect.objectContaining({
          batteryLevel: 10,
          reportedAt: at(-1_000),
        }) as DeviceDiagnosticsDto,
      });
      expect(devices.get(device.id)!.diagnosticsBatteryLevel).toBe(10);
    });
  });

  describe('fallos de PostgreSQL', () => {
    const DRIVER_MESSAGE = 'connect ECONNREFUSED 127.0.0.1:5432';

    it.each([
      [
        'conexion rechazada',
        Object.assign(new Error(DRIVER_MESSAGE), { code: 'ECONNREFUSED' }),
        'Error ECONNREFUSED',
      ],
      [
        'consulta fallida',
        new QueryFailedError(
          'UPDATE "devices" SET ... secret-in-query',
          ['secret-parameter'],
          Object.assign(new Error('deadlock detected'), { code: '40P01' }),
        ),
        'QueryFailedError 40P01',
      ],
    ])(
      '%s: 500 controlado y log sin mensaje del driver',
      async (_title, error, logged) => {
        const { device, publisher } = enroll();
        const logError = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        failWith = error;

        const thrown = await service
          .publish(publisher, FULL, T0)
          .catch((error: unknown) => error);

        expect(thrown).toBeInstanceOf(InternalServerErrorException);
        expect(logError).toHaveBeenCalledTimes(1);

        const [message] = logError.mock.calls[0] as [string];
        expect(message).toBe(
          `Could not persist diagnostics of device ${device.id}: ${logged}`,
        );
        expect(message).not.toContain(DRIVER_MESSAGE);
        expect(message).not.toContain('secret');
        expect(message).not.toContain(publisher.credentialId);
        expect(devices.get(device.id)!.diagnosticsReportedAt).toBeNull();
      },
    );

    it('un rechazo de autorizacion no se confunde con un fallo: sale tal cual', async () => {
      const { device, publisher } = enroll();
      devices.get(device.id)!.isActive = false;
      const logError = jest.spyOn(Logger.prototype, 'error');

      await expect(service.publish(publisher, FULL, T0)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(logError).not.toHaveBeenCalled();
    });
  });

  describe('limite de publicaciones', () => {
    it('la 11a publicacion seguida responde 429 con codigo, sin transaccion', async () => {
      const { publisher } = enroll();

      for (let i = 0; i < 10; i++)
        await service.publish(publisher, { batteryLevel: 50 }, at(i));

      const error = await service
        .publish(publisher, { batteryLevel: 50 }, at(10))
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toEqual(
        expect.objectContaining({
          code: DEVICE_DIAGNOSTICS_RATE_LIMITED,
          retryAfterSeconds: 6,
        }),
      );
      expect(transactions).toBe(10);
    });

    it('pasado el intervalo vuelve a aceptar, y otro dispositivo no se ve afectado', async () => {
      const { publisher } = enroll();
      const { publisher: other } = enroll();

      for (let i = 0; i < 10; i++)
        await service.publish(publisher, { batteryLevel: 50 }, at(i));

      await expect(
        service.publish(other, { batteryLevel: 50 }, at(11)),
      ).resolves.toEqual(expect.objectContaining({ applied: true }));

      await expect(
        service.publish(publisher, { batteryLevel: 51 }, at(6_010)),
      ).resolves.toEqual(expect.objectContaining({ applied: true }));
    });
  });
});
