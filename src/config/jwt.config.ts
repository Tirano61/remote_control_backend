import type { ConfigService } from '@nestjs/config';
import type { JwtSignOptions } from '@nestjs/jwt';
import { isProduction } from './production';

/** Minimo en produccion. Lo que se pide es `openssl rand -hex 32`: 64. */
export const JWT_SECRET_MIN_LENGTH = 32;

/** Numero y unidad. Sin unidad, jsonwebtoken lo lee como MILISEGUNDOS. */
const DURATION_PATTERN = /^[1-9]\d*\s?[smhd]$/;

/**
 * Secreto con el que se firman los JWT de una identidad.
 *
 * HS256 se puede atacar sin conexion a partir de un solo token, y con el secreto
 * se fabrica el de cualquier cuenta. Por eso en produccion uno corto, como los de
 * `.env.template`, impide arrancar. El error nunca lleva el valor.
 */
export const requireJwtSecret = (
  name: 'JWT_SECRET_KEY' | 'DEVICE_JWT_SECRET',
  config: Pick<ConfigService, 'get'>,
): string => {
  const secret = config.get<string>(name);

  if (!secret?.trim())
    throw new Error(`${name} no está definido en la configuración`);

  const production = isProduction({ NODE_ENV: config.get<string>('NODE_ENV') });

  if (production && secret.trim().length < JWT_SECRET_MIN_LENGTH)
    throw new Error(
      `${name} tiene que tener al menos ${JWT_SECRET_MIN_LENGTH} caracteres con NODE_ENV=production: openssl rand -hex 32`,
    );

  return secret;
};

/** Vigencia del Device JWT. Vacia es como ausente: 24 h. */
export const resolveDeviceJwtExpiresIn = (
  raw: string | undefined,
): JwtSignOptions['expiresIn'] => {
  const value = raw?.trim() || '24h';

  if (!DURATION_PATTERN.test(value))
    throw new Error(
      'DEVICE_JWT_EXPIRES_IN debe ser un numero con su unidad (s, m, h o d), por ejemplo 24h',
    );

  return value as JwtSignOptions['expiresIn'];
};
