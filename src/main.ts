import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { Logger } from '@nestjs/common';
import { SafeConsoleLogger } from './common/safe-console.logger';
import {
  resolveHttpCorsOrigins,
  resolveSocketIoCorsOrigins,
} from './config/cors.config';
import {
  configureHttpApp,
  resolveListenAddress,
} from './config/http-app.config';
import { resolveSocketIoHeartbeatConfig } from './config/socket-io-heartbeat.config';
import { SocketIoAdapter } from './config/socket-io.adapter';

async function bootstrap() {
  // Antes de crear la aplicacion, que ya conecta con PostgreSQL: un valor que no
  // vale impide arrancar. `ConfigModule` cargo el .env al importar AppModule.
  //
  // Sin CORS_ORIGINS se usan los origenes de desarrollo; en produccion, no
  // arranca.
  const httpOrigins = resolveHttpCorsOrigins();
  const socketIoOrigins = resolveSocketIoCorsOrigins();
  const heartbeat = resolveSocketIoHeartbeatConfig();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: new SafeConsoleLogger(),
  });

  configureHttpApp(app, httpOrigins);

  // Socket.IO tiene su propio CORS, que no se hereda del de HTTP y es del
  // servidor entero, no de cada namespace. Lo necesita sobre todo la Flutter
  // Web del técnico (/technicians); las tablets no son un navegador.
  //
  // El heartbeat (ping/pong de Engine.IO) tambien es del servidor entero.
  app.useWebSocketAdapter(new SocketIoAdapter(app, socketIoOrigins, heartbeat));
  new Logger('SocketIoAdapter').log(
    `Socket.IO heartbeat: pingInterval ${heartbeat.pingIntervalMs} ms, pingTimeout ${heartbeat.pingTimeoutMs} ms`,
  );

  // Sin esto un SIGTERM (systemd al reiniciar, un Ctrl+C) mata el proceso en el
  // acto: no se registra la desconexion de las tablets ni se cierra el pool.
  app.enableShutdownHooks();

  await app.listen(process.env.PORT ?? 3000, resolveListenAddress());
}

bootstrap().catch((error: unknown) => {
  // Solo el mensaje: el error completo puede llevar datos de la conexion.
  new Logger('Bootstrap').error(
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exit(1);
});
