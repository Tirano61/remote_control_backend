import {
  DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT,
  DEVICE_DIAGNOSTICS_RATE_LIMITED,
  DeviceDiagnosticsRateLimitedException,
  DeviceDiagnosticsRateLimiter,
} from './device-diagnostics-rate-limiter';

describe('DeviceDiagnosticsRateLimiter', () => {
  const T0 = 1_000_000;
  const limit = { capacity: 3, refillIntervalMs: 1_000 };

  it('valores por defecto: 10 seguidas, despues una cada 6 s', () => {
    expect(DEFAULT_DEVICE_DIAGNOSTICS_RATE_LIMIT).toEqual({
      capacity: 10,
      refillIntervalMs: 6_000,
    });

    const limiter = new DeviceDiagnosticsRateLimiter();

    for (let i = 0; i < 10; i++)
      expect(limiter.tryConsume('a', T0)).toEqual({ allowed: true });

    expect(limiter.tryConsume('a', T0)).toEqual({
      allowed: false,
      retryAfterMs: 6_000,
    });
    expect(limiter.tryConsume('a', T0 + 6_000)).toEqual({ allowed: true });
  });

  it('la primera publicacion de un dispositivo siempre pasa', () => {
    const limiter = new DeviceDiagnosticsRateLimiter(limit);

    expect(limiter.tryConsume('a', T0)).toEqual({ allowed: true });
  });

  it('agotada la cubeta rechaza e indica cuando habra ficha', () => {
    const limiter = new DeviceDiagnosticsRateLimiter(limit);

    for (let i = 0; i < 3; i++) limiter.tryConsume('a', T0);

    expect(limiter.tryConsume('a', T0 + 250)).toEqual({
      allowed: false,
      retryAfterMs: 750,
    });
    // Un rechazo no consume nada: sigue faltando lo mismo.
    expect(limiter.tryConsume('a', T0 + 500)).toEqual({
      allowed: false,
      retryAfterMs: 500,
    });
    expect(limiter.tryConsume('a', T0 + 1_000)).toEqual({ allowed: true });
  });

  it('cada dispositivo tiene su propia cubeta', () => {
    const limiter = new DeviceDiagnosticsRateLimiter(limit);

    for (let i = 0; i < 3; i++) limiter.tryConsume('a', T0);

    expect(limiter.tryConsume('a', T0).allowed).toBe(false);
    expect(limiter.tryConsume('b', T0)).toEqual({ allowed: true });
  });

  it('se rellena hasta la capacidad, nunca por encima', () => {
    const limiter = new DeviceDiagnosticsRateLimiter(limit);

    limiter.tryConsume('a', T0);

    // Mucho tiempo despues: solo `capacity` seguidas.
    const later = T0 + 3_600_000;
    for (let i = 0; i < 3; i++)
      expect(limiter.tryConsume('a', later)).toEqual({ allowed: true });
    expect(limiter.tryConsume('a', later).allowed).toBe(false);
  });

  it('un reloj que retrocede no regala fichas', () => {
    const limiter = new DeviceDiagnosticsRateLimiter(limit);

    for (let i = 0; i < 3; i++) limiter.tryConsume('a', T0);

    expect(limiter.tryConsume('a', T0 - 60_000).allowed).toBe(false);
  });

  it('olvida las cubetas que ya se llenaron', () => {
    const limiter = new DeviceDiagnosticsRateLimiter({
      capacity: 2,
      refillIntervalMs: 1,
    });

    limiter.tryConsume('a', Date.now() - 1_000);

    expect(limiter.size).toBe(0);
  });

  it('429 con codigo estable y segundos de espera redondeados hacia arriba', () => {
    const exception = new DeviceDiagnosticsRateLimitedException(1_200);

    expect(exception.getStatus()).toBe(429);
    expect(exception.getResponse()).toEqual({
      statusCode: 429,
      code: DEVICE_DIAGNOSTICS_RATE_LIMITED,
      message: 'Too many diagnostics reports',
      error: 'Too Many Requests',
      retryAfterSeconds: 2,
    });
    expect(
      (
        new DeviceDiagnosticsRateLimitedException(1).getResponse() as {
          retryAfterSeconds: number;
        }
      ).retryAfterSeconds,
    ).toBe(1);
  });
});
