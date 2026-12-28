import { HttpException, HttpStatus } from '@nestjs/common';
import {
  TokenBucketLimit,
  TokenBucketRateLimiter,
} from '../../common/token-bucket-rate-limiter';

/** Codigo estable del `400` por paquetes que no estan en el catalogo. */
export const DEVICE_APPLICATIONS_UNKNOWN_PACKAGE =
  'DEVICE_APPLICATIONS_UNKNOWN_PACKAGE';

/**
 * El inventario trae paquetes que el catalogo del backend no tiene. No se guardo
 * NADA: ni siquiera los paquetes conocidos del mismo inventario.
 *
 * `unknownPackageIds` repite los que mando la propia tablet, para su registro.
 * No dice nada del resto del catalogo.
 *
 * ```json
 * {
 *   "statusCode": 400,
 *   "code": "DEVICE_APPLICATIONS_UNKNOWN_PACKAGE",
 *   "message": "Unknown application packages",
 *   "error": "Bad Request",
 *   "unknownPackageIds": ["com.example.other"]
 * }
 * ```
 */
export class DeviceApplicationsUnknownPackageException extends HttpException {
  constructor(unknownPackageIds: readonly string[]) {
    super(
      {
        statusCode: HttpStatus.BAD_REQUEST,
        code: DEVICE_APPLICATIONS_UNKNOWN_PACKAGE,
        message: 'Unknown application packages',
        error: 'Bad Request',
        unknownPackageIds: [...unknownPackageIds],
      },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * Limite de inventarios por dispositivo: 10 de golpe y 10 por minuto sostenidos.
 * Como el del diagnostico, es una red de seguridad contra un cliente defectuoso,
 * no la politica de envio de la tablet.
 */
export const DEFAULT_DEVICE_APPLICATIONS_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

/** Cubetas por `deviceId` autenticado. Ver `TokenBucketRateLimiter`. */
export class DeviceApplicationsRateLimiter extends TokenBucketRateLimiter {
  constructor(
    limit: TokenBucketLimit = DEFAULT_DEVICE_APPLICATIONS_RATE_LIMIT,
  ) {
    super(limit);
  }
}

/** Codigo estable del `429` de `PUT /device/applications`. */
export const DEVICE_APPLICATIONS_RATE_LIMITED =
  'DEVICE_APPLICATIONS_RATE_LIMITED';

/**
 * El dispositivo envio demasiados inventarios seguidos. No se guardo nada.
 *
 * ```json
 * {
 *   "statusCode": 429,
 *   "code": "DEVICE_APPLICATIONS_RATE_LIMITED",
 *   "message": "Too many application inventories",
 *   "error": "Too Many Requests",
 *   "retryAfterSeconds": 6
 * }
 * ```
 */
export class DeviceApplicationsRateLimitedException extends HttpException {
  constructor(retryAfterMs: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: DEVICE_APPLICATIONS_RATE_LIMITED,
        message: 'Too many application inventories',
        error: 'Too Many Requests',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
