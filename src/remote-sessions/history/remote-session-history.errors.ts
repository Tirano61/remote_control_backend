import { ForbiddenException, HttpStatus } from '@nestjs/common';

/**
 * Codigo de aplicacion de `GET /remote-sessions/history`.
 *
 * Viaja en el campo `code` del cuerpo de error, ademas de lo que Nest pone
 * siempre (`statusCode`, `message`, `error`). Distingue este `403` del que da
 * `@Auth()` cuando falta el rol: aqui el rol es valido, lo que no lo es es el
 * alcance pedido.
 */
export const REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN =
  'REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN';

/**
 * Un `tecnico` sin rol `admin` pidio el historial de otro tecnico.
 *
 * Se responde igual exista o no ese tecnico: el error no confirma nada sobre
 * el id pedido.
 */
export class RemoteSessionHistoryTechnicianForbiddenException extends ForbiddenException {
  constructor() {
    super({
      statusCode: HttpStatus.FORBIDDEN,
      code: REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN,
      message:
        'Only an administrator can read the history of another technician',
      error: 'Forbidden',
    });
  }
}
