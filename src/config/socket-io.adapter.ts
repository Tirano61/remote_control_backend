import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';
import { MAX_SDP_LENGTH } from '../signaling/dto/webrtc-sdp.dto';
import type { SocketIoHeartbeatConfig } from './socket-io-heartbeat.config';

/**
 * Tamano maximo de un mensaje, en bytes. El de Socket.IO es 1 MB, y lo puede
 * ocupar cualquier conexion antes de autenticarse: con el limite de memoria del
 * servicio bastaban unos cientos. Con 4 bytes por caracter cabe de sobra el
 * mayor mensaje valido, una SDP de `MAX_SDP_LENGTH`.
 */
export const MAX_MESSAGE_BYTES = MAX_SDP_LENGTH * 4;

/**
 * Adaptador de Socket.IO con CORS y heartbeat configurables.
 *
 * En Socket.IO el CORS y el heartbeat son del SERVIDOR (de su Engine.IO), no de
 * cada namespace: `/devices` y `/technicians` comparten una unica instancia, asi
 * que las opciones que se pusieran en el decorador `@WebSocketGateway` de un
 * gateway solo se aplicarian si resultara ser el primero en inicializarse. Por
 * eso se configuran aqui, que es el unico punto por el que pasa la creacion del
 * servidor, y se aplican DESPUES de las opciones recibidas para que ningun
 * decorador las pueda sustituir.
 *
 * Los origenes salen de variables de entorno (ver `cors.config.ts`) y nunca se
 * usa `origin: '*'`. Las tablets no son un navegador y no envian cabecera
 * `Origin`, de modo que el CORS no cambia nada para `/devices`.
 *
 * El heartbeat llega ya validado (ver `socket-io-heartbeat.config.ts`) y los
 * clientes lo reciben en el handshake de Engine.IO.
 */
export class SocketIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly corsOrigins: string[],
    private readonly heartbeat: SocketIoHeartbeatConfig,
  ) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions): unknown {
    const server = super.createIOServer(port, {
      ...options,
      cors: {
        origin: this.corsOrigins,
        credentials: true,
      },
      pingInterval: this.heartbeat.pingIntervalMs,
      pingTimeout: this.heartbeat.pingTimeoutMs,
      maxHttpBufferSize: MAX_MESSAGE_BYTES,
      // No publicar /socket.io/socket.io.js: ningun cliente lo usa.
      serveClient: false,
    }) as Server;

    // Socket.IO crea siempre el namespace `/` y admite a cualquiera en el. Aqui no
    // lo usa nadie, y era la unica forma de mantener un socket sin autenticarse.
    server.of('/').use((_socket, next) => next(new Error('Unauthorized')));

    return server;
  }
}
