import { HttpException, HttpStatus } from '@nestjs/common';
import { TokenBucketLimit } from '../../common/token-bucket-rate-limiter';

/**
 * Peticiones de configuracion ICE por participante (tecnico o dispositivo):
 * 20 seguidas y, despues, una cada 3 s.
 *
 * Es una red de seguridad, no un regulador de la recuperacion. Un cliente pide
 * una configuracion por negociacion: la consola reintenta a los 0, 5, 15 y 30 s
 * y reinicia esa cuenta al reconectarse; la tablet, una por offer recibida. Con
 * la cubeta vacia sigue cabiendo una negociacion cada 3 s, mas rapido de lo que
 * ninguno de los dos puede negociar.
 */
export const ICE_CONFIG_RATE_LIMIT: TokenBucketLimit = {
  capacity: 20,
  refillIntervalMs: 3_000,
};

/** Codigo estable del `429` de los dos endpoints `ice-config`. */
export const ICE_CONFIG_RATE_LIMITED = 'ICE_CONFIG_RATE_LIMITED';

/**
 * Demasiadas peticiones seguidas. No se emitio ninguna credencial; las ya
 * emitidas siguen valiendo.
 */
export class IceConfigRateLimitedException extends HttpException {
  constructor(retryAfterMs: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: ICE_CONFIG_RATE_LIMITED,
        message: 'Too many ICE configuration requests',
        error: 'Too Many Requests',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
