import { HttpException, HttpStatus } from '@nestjs/common';
import { TokenBucketLimit } from '../../common/token-bucket-rate-limiter';

/**
 * Cambios de alias por dispositivo: 10 de golpe y 10 por minuto sostenidos. Una
 * persona no llega; un cliente defectuoso en bucle, si, y cada cambio avisa a
 * todas las consolas.
 */
export const DEVICE_ALIAS_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

/** Codigo estable del `429` de `PUT /device/alias`. */
export const DEVICE_ALIAS_RATE_LIMITED = 'DEVICE_ALIAS_RATE_LIMITED';

/** Demasiados cambios de alias seguidos. No se guardo nada. */
export class DeviceAliasRateLimitedException extends HttpException {
  constructor(retryAfterMs: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: DEVICE_ALIAS_RATE_LIMITED,
        message: 'Too many alias changes',
        error: 'Too Many Requests',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
