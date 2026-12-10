import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { Device } from '../entities/device.entity';
import { describeHandshakeFailure } from '../gateway/device-handshake-error';

/** Las dos columnas de presencia persistida de `devices`. */
export type DevicePresenceTimestampColumn =
  | 'lastConnectedAt'
  | 'lastDisconnectedAt';

/** Fechas de presencia tal como las ve la API. */
export interface DevicePresenceTimestamps {
  lastConnectedAt: Date | null;
  lastDisconnectedAt: Date | null;
}

/**
 * Esperas antes de cada reintento de una escritura fallida. Dos reintentos: un
 * corte breve de PostgreSQL (Neon despertando, una conexion reciclada) no deja
 * la fecha sin guardar, y un fallo largo no acumula temporizadores.
 */
export const PRESENCE_TIMESTAMP_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 5_000,
];

/**
 * Fechas PERSISTENTES de presencia: `lastConnectedAt` y `lastDisconnectedAt`.
 *
 * La presencia ONLINE/OFFLINE sigue siendo de `DevicePresenceService`, en
 * memoria. Este servicio solo guarda en PostgreSQL el instante de dos
 * transiciones que aquel le comunica:
 *
 * - `recordConnected`: se acepto (y registro) un socket autenticado.
 * - `recordDisconnected`: termino la presencia (se fue el ultimo socket, o una
 *   revocacion los cerro todos).
 *
 * Nunca se escribe por ping/pong de Engine.IO, por mensajes de signaling ni por
 * comandos: una escritura por socket aceptado y otra por fin de presencia.
 *
 * ORDEN. El instante lo toma quien llama, de forma sincrona, en el momento de
 * la transicion; aqui no se vuelve a leer el reloj. La escritura es un
 * `UPDATE` condicionado (`columna IS NULL OR columna < instante`), asi que una
 * escritura que llega tarde (un reintento, una consulta que espero un lock)
 * nunca pisa una fecha mas reciente. Cada columna es monotona por si sola y las
 * dos son independientes: no hace falta ninguna transaccion ni ningun lock
 * explicito.
 *
 * `updatedAt` NO cambia: la presencia no es una edicion del dispositivo.
 *
 * NO BLOQUEA LA PRESENCIA. Las escrituras salen en segundo plano: el gateway no
 * espera a PostgreSQL para aceptar un socket ni para darlo de baja, y un fallo
 * de la base de datos no rechaza ni cierra ninguna conexion. Se reintenta
 * {@link PRESENCE_TIMESTAMP_RETRY_DELAYS_MS} y, si sigue fallando, se registra
 * el error (sin el mensaje del driver, que puede llevar la consulta).
 *
 * LECTURA SIN CARRERAS. `device:presence-updated` sale en el mismo tick que la
 * transicion, y la web relee `GET /devices` en cuanto lo recibe: podria leer
 * la fila antes de que el `UPDATE` confirme. Por eso el ultimo instante
 * observado de cada columna se guarda tambien en memoria y `timestampsOf`
 * devuelve el mas reciente entre la fila y la memoria. No se borra al
 * confirmar: una lectura cuya instantanea fuera anterior al commit pero cuya
 * respuesta llegara despues volveria a ver el valor viejo. Como las columnas
 * solo avanzan, el maximo siempre es correcto. Cuesta dos fechas por
 * dispositivo conectado desde el arranque. Si la escritura se abandona tras los
 * reintentos, esta instancia lo sigue mostrando hasta reiniciarse.
 *
 * APAGADO. Con `app.close()` el servidor Socket.IO cierra sus sockets antes de
 * los hooks de apagado: las desconexiones se registran y
 * `onApplicationShutdown` espera a que terminen sus escrituras antes de que
 * TypeORM cierre la conexion. Un proceso que muere sin `app.close()` (crash,
 * `kill`, o una senal sin `enableShutdownHooks`) no registra ninguna
 * desconexion.
 */
@Injectable()
export class DevicePresenceTimestampsService implements OnApplicationShutdown {
  private readonly logger = new Logger(DevicePresenceTimestampsService.name);

  /** deviceId -> ultimo instante que esta instancia observo de cada columna. */
  private readonly observed = new Map<
    string,
    Partial<Record<DevicePresenceTimestampColumn, Date>>
  >();

  /** Escrituras lanzadas y todavia sin resolver. */
  private readonly inFlight = new Set<Promise<void>>();

  /** Reintentos programados. */
  private readonly retryTimers = new Set<NodeJS.Timeout>();

  private shuttingDown = false;

  constructor(
    @InjectRepository(Device)
    private readonly deviceRepository: Repository<Device>,
  ) {}

  /** El backend acepto un socket autenticado del dispositivo en `at`. */
  recordConnected(deviceId: string, at: Date): void {
    this.record('lastConnectedAt', deviceId, at);
  }

  /** El backend detecto en `at` el fin de la presencia del dispositivo. */
  recordDisconnected(deviceId: string, at: Date): void {
    this.record('lastDisconnectedAt', deviceId, at);
  }

  /**
   * Fechas de presencia del dispositivo para la API: lo persistido, o lo que
   * esta instancia observo despues si PostgreSQL aun no lo confirmo.
   *
   * Solo memoria: no hace ninguna consulta.
   */
  timestampsOf(
    device: Pick<Device, 'id' | 'lastConnectedAt' | 'lastDisconnectedAt'>,
  ): DevicePresenceTimestamps {
    const observed = this.observed.get(device.id);

    return {
      lastConnectedAt: latest(
        device.lastConnectedAt,
        observed?.lastConnectedAt,
      ),
      lastDisconnectedAt: latest(
        device.lastDisconnectedAt,
        observed?.lastDisconnectedAt,
      ),
    };
  }

  /**
   * Espera las escrituras en vuelo y descarta los reintentos pendientes.
   *
   * Corre despues de que Socket.IO cerrara los sockets (y por tanto despues de
   * registrar sus desconexiones) y antes de que TypeORM destruya el
   * `DataSource`, que es un modulo global y se apaga el ultimo.
   */
  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;

    if (this.retryTimers.size > 0)
      this.logger.warn(
        `Shutting down: ${this.retryTimers.size} presence timestamp retr${this.retryTimers.size === 1 ? 'y' : 'ies'} dropped`,
      );

    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();

    await Promise.allSettled([...this.inFlight]);
  }

  private record(
    column: DevicePresenceTimestampColumn,
    deviceId: string,
    at: Date,
  ): void {
    const observed = this.observed.get(deviceId) ?? {};
    const previous = observed[column];

    if (previous && previous.getTime() >= at.getTime()) {
      // Ya hay un instante igual o mas reciente en camino: el condicional de
      // PostgreSQL descartaria este de todas formas.
      return;
    }

    observed[column] = at;
    this.observed.set(deviceId, observed);

    this.attempt(column, deviceId, at, 0);
  }

  private attempt(
    column: DevicePresenceTimestampColumn,
    deviceId: string,
    at: Date,
    failures: number,
  ): void {
    const write = this.persist(column, deviceId, at).then(
      () => undefined,
      (error: unknown) =>
        this.failed(column, deviceId, at, failures + 1, error),
    );

    this.inFlight.add(write);
    void write.finally(() => this.inFlight.delete(write));
  }

  /**
   * `UPDATE` condicionado: solo avanza la columna, nunca la retrasa.
   *
   * `updatedAt` se reasigna a si mismo para que TypeORM no lo ponga a
   * `CURRENT_TIMESTAMP` (lo hace por defecto en cualquier `UPDATE` de una
   * entidad con `@UpdateDateColumn`).
   */
  private async persist(
    column: DevicePresenceTimestampColumn,
    deviceId: string,
    at: Date,
  ): Promise<void> {
    const values = {
      [column]: at,
      updatedAt: () => '"updatedAt"',
    } as QueryDeepPartialEntity<Device>;

    await this.deviceRepository
      .createQueryBuilder()
      .update(Device)
      .set(values)
      .where('id = :deviceId', { deviceId })
      .andWhere(`("${column}" IS NULL OR "${column}" < :at)`, { at })
      .execute();
  }

  private failed(
    column: DevicePresenceTimestampColumn,
    deviceId: string,
    at: Date,
    failures: number,
    error: unknown,
  ): void {
    const delay = PRESENCE_TIMESTAMP_RETRY_DELAYS_MS[failures - 1];

    if (delay === undefined || this.shuttingDown) {
      this.logger.error(
        `Could not persist ${column} of device ${deviceId} after ${failures} attempt(s): ${describeHandshakeFailure(error)}`,
      );
      return;
    }

    this.logger.warn(
      `Could not persist ${column} of device ${deviceId} (${describeHandshakeFailure(error)}): retrying in ${delay} ms`,
    );

    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);

      // Si entretanto se observo un instante posterior, su propia escritura lo
      // cubre: reintentar este seria un `UPDATE` que no cambia nada.
      if (this.observed.get(deviceId)?.[column]?.getTime() !== at.getTime())
        return;

      this.attempt(column, deviceId, at, failures);
    }, delay);

    // Un reintento pendiente no mantiene vivo el proceso.
    timer.unref();
    this.retryTimers.add(timer);
  }
}

const latest = (
  persisted: Date | null | undefined,
  observed: Date | undefined,
): Date | null => {
  if (!observed) return persisted ?? null;
  if (!persisted) return observed;

  return observed.getTime() > persisted.getTime() ? observed : persisted;
};
