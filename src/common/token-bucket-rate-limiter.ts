/**
 * Cubeta de fichas: hasta {@link capacity} peticiones seguidas y, despues, una
 * cada {@link refillIntervalMs}.
 */
export interface TokenBucketLimit {
  capacity: number;
  refillIntervalMs: number;
}

/** Resultado de pedir una ficha. */
export type TokenBucketDecision =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number };

interface Bucket {
  tokens: number;
  /** Instante (ms) al que corresponde `tokens`. */
  at: number;
}

/**
 * Cubetas en MEMORIA de esta instancia, una por clave (la identidad
 * autenticada, nunca un dato del cliente).
 *
 * Igual que la presencia: con varias instancias cada una llevaria su propia
 * cuenta. Una cubeta llena equivale a no tenerla. Un reinicio del proceso
 * devuelve todas las fichas.
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly limit: TokenBucketLimit) {}

  /** Consume una ficha de `key` si la hay. Sincrono: sin carreras. */
  tryConsume(key: string, now: number = Date.now()): TokenBucketDecision {
    const { capacity, refillIntervalMs } = this.limit;
    const bucket = this.buckets.get(key);

    // Un reloj que retrocede no regala ni quita fichas.
    const elapsed = bucket ? Math.max(0, now - bucket.at) : 0;
    const tokens = bucket
      ? Math.min(capacity, bucket.tokens + elapsed / refillIntervalMs)
      : capacity;

    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });

      return {
        allowed: false,
        retryAfterMs: Math.ceil((1 - tokens) * refillIntervalMs),
      };
    }

    this.buckets.set(key, { tokens: tokens - 1, at: now });

    return { allowed: true };
  }

  /** Claves con una cubeta que no esta llena. Para las pruebas. */
  get size(): number {
    this.prune(Date.now());
    return this.buckets.size;
  }

  private prune(now: number): void {
    const { capacity, refillIntervalMs } = this.limit;

    for (const [key, bucket] of this.buckets) {
      const tokens =
        bucket.tokens + Math.max(0, now - bucket.at) / refillIntervalMs;

      if (tokens >= capacity) this.buckets.delete(key);
    }
  }
}
