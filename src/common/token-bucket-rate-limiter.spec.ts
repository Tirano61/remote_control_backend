import { TokenBucketRateLimiter } from './token-bucket-rate-limiter';

describe('TokenBucketRateLimiter con claves de Internet', () => {
  const bucketsOf = (limiter: TokenBucketRateLimiter): number =>
    (limiter as unknown as { buckets: Map<string, unknown> }).buckets.size;

  it('no crece sin fin: las cubetas ya llenas se borran solas', () => {
    const limiter = new TokenBucketRateLimiter({
      capacity: 10,
      refillIntervalMs: 6_000,
    });

    // Una direccion nueva cada 10 ms durante media hora: 180 000.
    for (let i = 0; i < 180_000; i++) limiter.tryConsume(`ip-${i}`, i * 10);

    // Una cubeta tocada una vez se llena en 6 s: solo hacen falta unas 600.
    expect(bucketsOf(limiter)).toBeLessThanOrEqual(2_000);
  });

  it('y borrar las demas no devuelve fichas a quien las agoto', () => {
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillIntervalMs: 60_000,
    });

    limiter.tryConsume('agotada', 0);
    limiter.tryConsume('agotada', 0);
    for (let i = 0; i < 5_000; i++) limiter.tryConsume(`ip-${i}`, i);

    expect(limiter.tryConsume('agotada', 5_000).allowed).toBe(false);
  });
});
