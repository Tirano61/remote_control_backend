import { HttpException, HttpStatus } from '@nestjs/common';
import {
  TokenBucketLimit,
  TokenBucketRateLimiter,
} from '../../common/token-bucket-rate-limiter';

/**
 * Limite de publicaciones de diagnostico por dispositivo: 10 de golpe y 10 por
 * minuto sostenidas.
 *
 * No es la politica de publicacion de la tablet (esa es del cliente: al
 * autenticarse, ante un cambio relevante y con su propio limite). Es una red de
 * seguridad contra un cliente defectuoso o abusivo, holgada a proposito: un
 * dispositivo que publica al reconectarse solo la alcanza si ya envio mas de
 * `capacity` diagnosticos en el ultimo minuto.
 */
export const DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

/** Cubetas por `deviceId` autenticado. Ver `TokenBucketRateLimiter`. */
export class DeviceDiagnosticsRateLimiter extends TokenBucketRateLimiter {
  constructor(limit: TokenBucketLimit = DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT) {
    super(limit);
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
