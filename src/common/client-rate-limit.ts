import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { isIPv4, isIPv6 } from 'net';
import {
  TokenBucketLimit,
  TokenBucketRateLimiter,
} from './token-bucket-rate-limiter';

/**
 * Codigo estable del `429` de los endpoints que comprueban un secreto: los
 * publicos de autenticacion y `PATCH /auth/users/:id/password`.
 */
export const AUTH_RATE_LIMITED = 'AUTH_RATE_LIMITED';

/** Demasiados intentos desde la misma direccion. No se comprobo nada. */
export class AuthRateLimitedException extends HttpException {
  constructor(retryAfterMs: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: AUTH_RATE_LIMITED,
        message: 'Too many attempts',
        error: 'Too Many Requests',
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/** Los cuatro primeros grupos de una IPv6, rellenando el `::`. */
const ipv6Network = (ip: string): string => {
  const [head, tail] = ip.split('%')[0].toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;

  return [...left, ...Array<string>(Math.max(0, zeros)).fill('0'), ...right]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':');
};

/**
 * A quien se le cuentan los intentos.
 *
 * Una IPv4, tambien cuando llega como `::ffff:a.b.c.d`. De una IPv6, su red /64:
 * es lo que recibe un solo cliente, y contando direcciones sueltas dispondria de
 * 2^64 cubetas.
 */
export const clientKey = (ip: string | undefined): string => {
  if (!ip) return 'unknown';

  const mapped = ip.toLowerCase().startsWith('::ffff:') ? ip.slice(7) : ip;

  if (isIPv4(mapped)) return mapped;

  return isIPv6(ip) ? ipv6Network(ip) : ip;
};

const CLIENT_RATE_LIMIT = 'client-rate-limit';

/**
 * Limita los intentos por direccion de origen.
 *
 * La direccion es `request.ip`. Detras de Nginx es la del cliente porque
 * `configureHttpApp` solo se fia de `X-Forwarded-For` cuando la conexion llega
 * por loopback: quien se conecte directamente no puede inventarsela.
 */
@Injectable()
export class ClientRateLimitGuard implements CanActivate {
  /** Cada endpoint lleva su cuenta. */
  private readonly limiters = new Map<unknown, TokenBucketRateLimiter>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const handler = context.getHandler();
    let limiter = this.limiters.get(handler);

    if (!limiter) {
      limiter = new TokenBucketRateLimiter(
        this.reflector.get<TokenBucketLimit>(CLIENT_RATE_LIMIT, handler),
      );
      this.limiters.set(handler, limiter);
    }

    const { ip } = context.switchToHttp().getRequest<Request>();
    const decision = limiter.tryConsume(clientKey(ip));

    if (!decision.allowed)
      throw new AuthRateLimitedException(decision.retryAfterMs);

    return true;
  }
}

/**
 * Para los endpoints que comprueban un secreto: los publicos de autenticacion y
 * `PATCH /auth/users/:id/password`, que pide la contrasena del administrador.
 * No protege la ruta ni sustituye a `@Auth()` o `@DeviceAuth()`.
 *
 * Junto a `@Auth()`, el orden de los decoradores decide si cuenta tambien las
 * peticiones sin token: se aplican de abajo arriba.
 */
export const LimitByClient = (limit: TokenBucketLimit) =>
  applyDecorators(
    SetMetadata(CLIENT_RATE_LIMIT, limit),
    UseGuards(ClientRateLimitGuard),
  );
