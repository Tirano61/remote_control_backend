import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { isProduction } from './production';

/** Lo que tiene que cumplir cualquier instancia que atienda HTTP. */
export const configureHttpApp = (
  app: NestExpressApplication,
  corsOrigins: string[],
): void => {
  // Con Nginx delante, la conexion llega siempre por loopback y la direccion del
  // cliente viaja en `X-Forwarded-For`. De cualquier otro origen no se acepta esa
  // cabecera: la puede escribir quien quiera. Lo usan los limites por cliente.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');

  app.enableCors({
    origin: corsOrigins,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders:
      'Content-Type, Authorization, Accept, Origin, X-Requested-With',
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
};

/**
 * Direccion en la que escucha. En produccion, por defecto solo loopback: entra lo
 * que pasa por Nginx. En desarrollo todas, porque la tablet llega por la red local.
 */
export const resolveListenAddress = (
  env: Record<string, string | undefined> = process.env,
): string =>
  env.LISTEN_ADDRESS?.trim() || (isProduction(env) ? '127.0.0.1' : '0.0.0.0');
