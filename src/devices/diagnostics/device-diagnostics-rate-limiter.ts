import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Limite de publicaciones de diagnostico por dispositivo.
 *
 * Cubeta de fichas: hasta {@link capacity} publicaciones seguidas y, despues, una
 * cada {@link refillIntervalMs}. Con los valores por defecto, 10 de golpe y 10
 * por minuto sostenidas.
 *
 * No es la politica de publicacion de la tablet (esa es del cliente: al
 * autenticarse, ante un cambio relevante y con su propio limite). Es una red de
 * seguridad contra un cliente defectuoso o abusivo, holgada a proposito: un
 * dispositivo que publica al reconectarse solo la alcanza si ya envio mas de
 * {@link capacity} diagnosticos en el ultimo minuto.
 */
export interface DeviceDiagnosticsRateLimit {
  capacity: number;
  refillIntervalMs: number;
}

export const DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT: DeviceDiagnosticsRateLimit =
  {
    capacity: 10,
    refillIntervalMs: 6_000,
  };

/** Resultado de pedir una ficha. */
export type DeviceDiagnosticsRateDecision =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number };

interface Bucket {
  tokens: number;
  /** Instante (ms) al que corresponde `tokens`. */
  at: number;
}

/**
 * Cubetas en MEMORIA de esta instancia, por `deviceId` autenticado.
 *
 * Igual que la presencia: con varias instancias cada una llevaria su propia
 * cuenta. Una cubeta llena equivale a no tenerla, asi que se borra en cuanto
 * se rellena del todo: el mapa solo guarda dispositivos que publicaron hace
 * poco. Un reinicio del proceso devuelve todas las fichas.
 */
export class DeviceDiagnosticsRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: DeviceDiagnosticsRateLimit = DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT,
  ) {}

  /** Consume una ficha de `deviceId` si la hay. Sincrono: sin carreras. */
  tryConsume(
    deviceId: string,
    now: number = Date.now(),
  ): DeviceDiagnosticsRateDecision {
    const { capacity, refillIntervalMs } = this.limit;
    const bucket = this.buckets.get(deviceId);

    // Un reloj que retrocede no regala ni quita fichas.
    const elapsed = bucket ? Math.max(0, now - bucket.at) : 0;
    const tokens = bucket
      ? Math.min(capacity, bucket.tokens + elapsed / refillIntervalMs)
      : capacity;

    if (tokens < 1) {
      this.buckets.set(deviceId, { tokens, at: now });

      return {
        allowed: false,
        retryAfterMs: Math.ceil((1 - tokens) * refillIntervalMs),
      };
    }

    this.buckets.set(deviceId, { tokens: tokens - 1, at: now });

    return { allowed: true };
  }

  /** Dispositivos con una cubeta que no esta llena. Para las pruebas. */
  get size(): number {
    this.prune(Date.now());
    return this.buckets.size;
  }

  private prune(now: number): void {
    const { capacity, refillIntervalMs } = this.limit;

    for (const [deviceId, bucket] of this.buckets) {
      const tokens =
        bucket.tokens + Math.max(0, now - bucket.at) / refillIntervalMs;

      if (tokens >= capacity) this.buckets.delete(deviceId);
    }
  }
}

/** Codigo estable del `429` de `POST /device/diagnostics`. */
export const DEVICE_DIAGNOSTICS_RATE_LIMITED =
  'DEVICE_DIAGNOSTICS_RATE_LIMITED';

/**
 * El dispositivo publico demasiados diagnosticos seguidos. No se guardo nada.
 *
 * ```json
 * {
 *   "statusCode": 429,
 *   "code": "DEVICE_DIAGNOSTICS_RATE_LIMITED",
 *   "message": "Too many diagnostics reports",
 *   "error": "Too Many Requests",
 *   "retryAfterSeconds": 6
 * }
 * ```
 */
export class DeviceDiagnosticsRateLimitedException extends HttpException {
  constructor(retryAfterMs: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: DEVICE_DIAGNOSTICS_RATE_LIMITED,
        message: 'Too many diagnostics reports',
        error: 'Too Many Requests',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
