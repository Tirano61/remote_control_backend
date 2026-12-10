import { Logger } from '@nestjs/common';
import { QueryFailedError, Repository } from 'typeorm';
import { Device } from '../entities/device.entity';
import {
  DevicePresenceTimestampsService,
  PRESENCE_TIMESTAMP_RETRY_DELAYS_MS,
} from './device-presence-timestamps.service';

/**
 * Persistencia de `lastConnectedAt` / `lastDisconnectedAt`.
 *
 * El repositorio es simulado: aqui se prueba que `UPDATE` se pide (condicionado
 * y sin tocar `updatedAt`), el orden, los reintentos y lo que ve la API
 * mientras PostgreSQL no confirmo. Que el condicional funcione de verdad se
 * prueba contra PostgreSQL en `test/presence-timestamps.db-spec.ts`.
 */
const DEVICE_A = '550e8400-e29b-41d4-a716-446655440000';
const DEVICE_B = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

const T0 = new Date('2026-12-10T12:00:00.000Z');
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs);

/** Un `UPDATE` tal como lo construyo el servicio. */
interface IssuedUpdate {
  values: Record<string, unknown>;
  where: string;
  whereParams: Record<string, unknown>;
  andWhere: string;
  andWhereParams: Record<string, unknown>;
}

/** Error del driver como lo entrega TypeORM, con un mensaje que no debe salir al log. */
const driverFailure = () =>
  new QueryFailedError(
    'UPDATE "devices" SET ... -- consulta con datos',
    [],
    Object.assign(new Error('connection terminated: password=hunter2'), {
      code: '57P01',
    }),
  );

describe('DevicePresenceTimestampsService', () => {
  let service: DevicePresenceTimestampsService;
  let issued: IssuedUpdate[];
  /** Resultado de cada `execute`, en orden; sin entrada, exito inmediato. */
  let outcomes: Array<() => Promise<unknown>>;
  let logError: jest.SpyInstance;
  let logWarn: jest.SpyInstance;

  const deviceRow = (
    overrides: Partial<Device> = {},
  ): Pick<Device, 'id' | 'lastConnectedAt' | 'lastDisconnectedAt'> => ({
    id: DEVICE_A,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    ...overrides,
  });

  /** Deja correr las promesas ya resueltas (sin avanzar los temporizadores). */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });

    issued = [];
    outcomes = [];

    const repository = {
      createQueryBuilder: () => {
        const update: Partial<IssuedUpdate> = {};

        const builder = {
          update: () => builder,
          set: (values: Record<string, unknown>) => {
            update.values = values;
            return builder;
          },
          where: (sql: string, params: Record<string, unknown>) => {
            update.where = sql;
            update.whereParams = params;
            return builder;
          },
          andWhere: (sql: string, params: Record<string, unknown>) => {
            update.andWhere = sql;
            update.andWhereParams = params;
            return builder;
          },
          execute: () => {
            issued.push(update as IssuedUpdate);
            const outcome = outcomes.shift();
            return outcome ? outcome() : Promise.resolve({ affected: 1 });
          },
        };

        return builder;
      },
    };

    service = new DevicePresenceTimestampsService(
      repository as unknown as Repository<Device>,
    );

    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    logWarn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('UPDATE', () => {
    it('conexion: avanza solo lastConnectedAt, condicionado, sin tocar updatedAt', async () => {
      service.recordConnected(DEVICE_A, at(0));
      await flush();

      expect(issued).toHaveLength(1);

      const [update] = issued;

      expect(Object.keys(update.values).sort()).toEqual([
        'lastConnectedAt',
        'updatedAt',
      ]);
      expect(update.values.lastConnectedAt).toEqual(at(0));
      // `updatedAt = "updatedAt"`: TypeORM no lo pone a CURRENT_TIMESTAMP.
      expect((update.values.updatedAt as () => string)()).toBe('"updatedAt"');
      expect(update.whereParams).toEqual({ deviceId: DEVICE_A });
      expect(update.andWhere).toBe(
        '("lastConnectedAt" IS NULL OR "lastConnectedAt" < :at)',
      );
      expect(update.andWhereParams).toEqual({ at: at(0) });
    });

    it('desconexion: avanza solo lastDisconnectedAt, condicionado', async () => {
      service.recordDisconnected(DEVICE_A, at(5_000));
      await flush();

      expect(issued).toHaveLength(1);
      expect(Object.keys(issued[0].values).sort()).toEqual([
        'lastDisconnectedAt',
        'updatedAt',
      ]);
      expect(issued[0].andWhere).toBe(
        '("lastDisconnectedAt" IS NULL OR "lastDisconnectedAt" < :at)',
      );
      expect(issued[0].andWhereParams).toEqual({ at: at(5_000) });
    });

    it('un UPDATE por transicion, nada mas', async () => {
      service.recordConnected(DEVICE_A, at(0));
      service.recordDisconnected(DEVICE_A, at(10_000));
      service.recordConnected(DEVICE_A, at(10_500));
      await flush();

      expect(issued).toHaveLength(3);
    });

    it('fechas fuera de orden: un instante anterior al ya observado no se envia', async () => {
      service.recordConnected(DEVICE_A, at(2_000));
      service.recordConnected(DEVICE_A, at(1_000));
      service.recordConnected(DEVICE_A, at(2_000));
      await flush();

      expect(issued).toHaveLength(1);
      expect(issued[0].andWhereParams).toEqual({ at: at(2_000) });
    });

    it('dos dispositivos no comparten instantes', async () => {
      service.recordConnected(DEVICE_A, at(2_000));
      service.recordConnected(DEVICE_B, at(1_000));
      await flush();

      expect(issued.map((update) => update.whereParams)).toEqual([
        { deviceId: DEVICE_A },
        { deviceId: DEVICE_B },
      ]);
    });
  });

  describe('timestampsOf (lo que responde la API)', () => {
    it('dispositivo historico sin fechas: null y null', () => {
      expect(service.timestampsOf(deviceRow())).toEqual({
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      });
    });

    it('sin nada pendiente devuelve lo persistido', () => {
      expect(
        service.timestampsOf(
          deviceRow({ lastConnectedAt: at(0), lastDisconnectedAt: at(1) }),
        ),
      ).toEqual({ lastConnectedAt: at(0), lastDisconnectedAt: at(1) });
    });

    it('mientras el UPDATE no termina ya devuelve el instante observado', () => {
      let finish!: () => void;
      outcomes.push(
        () => new Promise((resolve) => (finish = () => resolve({}))),
      );

      service.recordConnected(DEVICE_A, at(9_000));

      // La web relee GET /devices nada mas recibir `device:presence-updated`:
      // la fila todavia tiene el valor anterior.
      expect(
        service.timestampsOf(deviceRow({ lastConnectedAt: at(0) })),
      ).toEqual({ lastConnectedAt: at(9_000), lastDisconnectedAt: null });

      finish();
    });

    it('confirmado el UPDATE, una fila leida ANTES del commit sigue viendo el instante nuevo', async () => {
      service.recordConnected(DEVICE_A, at(9_000));
      await flush();

      // Instantanea anterior al commit cuya respuesta llega despues de
      // confirmar la escritura.
      expect(
        service.timestampsOf(deviceRow({ lastConnectedAt: at(0) })),
      ).toEqual({ lastConnectedAt: at(9_000), lastDisconnectedAt: null });
    });

    it('confirmado el UPDATE, una fila mas reciente manda', async () => {
      service.recordConnected(DEVICE_A, at(9_000));
      await flush();

      // Una fila mas reciente (otra escritura confirmada) no se tapa.
      expect(
        service.timestampsOf(deviceRow({ lastConnectedAt: at(12_000) })),
      ).toEqual({ lastConnectedAt: at(12_000), lastDisconnectedAt: null });
    });

    it('lo persistido mas reciente gana a lo observado', () => {
      outcomes.push(() => new Promise(() => undefined));

      service.recordDisconnected(DEVICE_A, at(1_000));

      expect(
        service.timestampsOf(deviceRow({ lastDisconnectedAt: at(5_000) })),
      ).toEqual({ lastConnectedAt: null, lastDisconnectedAt: at(5_000) });
    });

    it('lo observado de un dispositivo no aparece en otro', () => {
      outcomes.push(() => new Promise(() => undefined));

      service.recordConnected(DEVICE_A, at(1_000));

      expect(service.timestampsOf(deviceRow({ id: DEVICE_B }))).toEqual({
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      });
    });
  });

  describe('fallos de PostgreSQL', () => {
    it('reintenta con espera y, si se recupera, persiste el mismo instante', async () => {
      outcomes.push(() => Promise.reject(driverFailure()));

      service.recordDisconnected(DEVICE_A, at(0));
      await flush();

      expect(issued).toHaveLength(1);
      expect(logWarn).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(
        PRESENCE_TIMESTAMP_RETRY_DELAYS_MS[0],
      );

      expect(issued).toHaveLength(2);
      expect(issued[1].andWhereParams).toEqual({ at: at(0) });
      expect(logError).not.toHaveBeenCalled();
      expect(service.timestampsOf(deviceRow()).lastDisconnectedAt).toEqual(
        at(0),
      );
    });

    it('agotados los reintentos lo registra sin el mensaje del driver y la instancia lo sigue mostrando', async () => {
      for (let i = 0; i <= PRESENCE_TIMESTAMP_RETRY_DELAYS_MS.length; i++)
        outcomes.push(() => Promise.reject(driverFailure()));

      service.recordConnected(DEVICE_A, at(0));

      await jest.runAllTimersAsync();

      expect(issued).toHaveLength(
        PRESENCE_TIMESTAMP_RETRY_DELAYS_MS.length + 1,
      );
      expect(logError).toHaveBeenCalledTimes(1);

      const logged = [
        ...(logError.mock.calls as unknown[][]),
        ...(logWarn.mock.calls as unknown[][]),
      ]
        .flat()
        .join(' ');

      expect(logged).toContain('QueryFailedError 57P01');
      expect(logged).not.toContain('hunter2');
      expect(logged).not.toContain('consulta con datos');

      expect(service.timestampsOf(deviceRow()).lastConnectedAt).toEqual(at(0));
    });

    it('un reintento que ya quedo superado por un instante posterior no se envia', async () => {
      outcomes.push(() => Promise.reject(driverFailure()));

      service.recordConnected(DEVICE_A, at(0));
      await flush();

      // Nueva conexion antes del reintento: su UPDATE cubre al anterior.
      service.recordConnected(DEVICE_A, at(500));
      await flush();

      await jest.runAllTimersAsync();

      expect(issued.map((update) => update.andWhereParams)).toEqual([
        { at: at(0) },
        { at: at(500) },
      ]);
    });

    it('el fallo no sale hacia quien registra la transicion', () => {
      outcomes.push(() => Promise.reject(driverFailure()));

      expect(() => service.recordConnected(DEVICE_A, at(0))).not.toThrow();
    });
  });

  describe('apagado', () => {
    it('espera las escrituras en vuelo antes de dejar cerrar TypeORM', async () => {
      let finish!: () => void;
      outcomes.push(
        () => new Promise((resolve) => (finish = () => resolve({}))),
      );

      service.recordDisconnected(DEVICE_A, at(0));

      let done = false;
      const shutdown = service.onApplicationShutdown().then(() => {
        done = true;
      });

      await flush();
      expect(done).toBe(false);

      finish();
      await shutdown;

      expect(done).toBe(true);
    });

    it('descarta los reintentos pendientes y no programa otros', async () => {
      outcomes.push(() => Promise.reject(driverFailure()));

      service.recordConnected(DEVICE_A, at(0));
      await flush();

      expect(jest.getTimerCount()).toBe(1);

      await service.onApplicationShutdown();

      expect(jest.getTimerCount()).toBe(0);

      await jest.runAllTimersAsync();
      expect(issued).toHaveLength(1);
    });
  });
});
