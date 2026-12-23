import {
  ConflictException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

/**
 * Codigos de aplicacion de la administracion de dispositivos
 * (`GET /devices/:id`, `PATCH /devices/:id`, `POST /devices/:id/enrollment`,
 * `DELETE /devices/:id`).
 *
 * Viajan en el campo `code` del cuerpo de error. Son parte del contrato: el
 * cliente decide por el codigo, nunca por el texto.
 */

/** No hay ningun dispositivo con ese id, o esta eliminado. */
export const DEVICE_NOT_FOUND = 'DEVICE_NOT_FOUND';

/**
 * El dispositivo tiene una asistencia remota viva (`CONNECTING` o `ACTIVE`), o
 * una de sus solicitudes esta cambiando en ese mismo instante. No se elimino
 * nada.
 */
export const DEVICE_ACTIVE_ASSISTANCE = 'DEVICE_ACTIVE_ASSISTANCE';

/**
 * La eliminacion quedo CONFIRMADA en PostgreSQL, pero la desconexion en tiempo
 * real no termino de aplicarse. Repetir el `DELETE` es seguro: la vuelve a
 * aplicar entera.
 */
export const DEVICE_REVOCATION_INCOMPLETE = 'DEVICE_REVOCATION_INCOMPLETE';

/**
 * Dispositivo inexistente o eliminado: para la API son lo mismo.
 *
 * El id no viaja en el mensaje: el cliente ya lo tiene, y el texto no es parte
 * del contrato.
 */
export class DeviceNotFoundException extends NotFoundException {
  constructor() {
    super({
      statusCode: HttpStatus.NOT_FOUND,
      code: DEVICE_NOT_FOUND,
      message: 'Device not found',
      error: 'Not Found',
    });
  }
}

/** Ver `DEVICE_ACTIVE_ASSISTANCE`. */
export class DeviceActiveAssistanceException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: DEVICE_ACTIVE_ASSISTANCE,
      message:
        'The device has a remote assistance in progress; end it before deleting the device',
      error: 'Conflict',
    });
  }
}

/** Ver `DEVICE_REVOCATION_INCOMPLETE`. */
export class DeviceRevocationIncompleteException extends InternalServerErrorException {
  constructor() {
    super({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: DEVICE_REVOCATION_INCOMPLETE,
      message:
        'The device was deleted, but realtime revocation could not be fully applied. Repeat the request.',
      error: 'Internal Server Error',
    });
  }
}
