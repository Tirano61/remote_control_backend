import {
  ConflictException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

/**
 * Codigos de aplicacion de `PATCH /auth/users/:id`,
 * `PATCH /auth/users/:id/password` y `DELETE /auth/users/:id`.
 *
 * Viajan en el campo `code` del cuerpo de error, ademas de lo que Nest pone
 * siempre (`statusCode`, `message`, `error`). Son parte del contrato: el
 * cliente decide por el codigo, nunca por el texto.
 */

/** No hay ninguna cuenta con ese id, o esta eliminada. */
export const USER_NOT_FOUND = 'USER_NOT_FOUND';

/** Un administrador intento desactivar su propia cuenta. */
export const USER_SELF_DEACTIVATION = 'USER_SELF_DEACTIVATION';

/** Un administrador intento eliminar su propia cuenta. */
export const USER_SELF_DELETION = 'USER_SELF_DELETION';

/**
 * La operacion dejaria el sistema sin ningun administrador activo (no
 * eliminado).
 *
 * Con las reglas actuales no se alcanza por la API: quien elimina o desactiva
 * es un administrador activo, comprobado con su fila bloqueada, y nunca su
 * propia cuenta. Se comprueba igual, dentro de la transaccion y con el conjunto
 * de administradores serializado, para que esa garantia no dependa solo de
 * aquellas dos reglas.
 */
export const LAST_ACTIVE_ADMIN = 'LAST_ACTIVE_ADMIN';

/**
 * La eliminacion dejaria el sistema sin ninguna cuenta. Mismo caracter
 * defensivo que `LAST_ACTIVE_ADMIN`.
 */
export const LAST_USER = 'LAST_USER';

/**
 * El cambio (de `isActive`, de la contrasena o la eliminacion) quedo CONFIRMADO
 * en PostgreSQL, con el cierre de las sesiones, pero la revocacion en tiempo
 * real no termino de aplicarse. Repetir la misma peticion es seguro y la vuelve
 * a aplicar entera.
 */
export const USER_REVOCATION_INCOMPLETE = 'USER_REVOCATION_INCOMPLETE';

/**
 * Cuenta inexistente o eliminada: para la API son lo mismo.
 *
 * El id no viaja en el mensaje: el cliente ya lo tiene, y el texto no es parte
 * del contrato.
 */
export class UserNotFoundException extends NotFoundException {
  constructor() {
    super({
      statusCode: HttpStatus.NOT_FOUND,
      code: USER_NOT_FOUND,
      message: 'User not found',
      error: 'Not Found',
    });
  }
}

/**
 * Nadie desactiva su propia cuenta por esta via.
 *
 * Ademas de evitar que un administrador se deje fuera por accidente, es lo que
 * garantiza que siempre quede al menos un administrador activo: quien desactiva
 * tiene que ser un administrador activo (se comprueba con su fila bloqueada) y
 * distinto de la cuenta desactivada.
 */
export class UserSelfDeactivationException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: USER_SELF_DEACTIVATION,
      message: 'An administrator cannot deactivate their own account',
      error: 'Conflict',
    });
  }
}

/**
 * Nadie elimina su propia cuenta por esta via: por el mismo motivo que no se
 * desactiva, y porque quien elimina tiene que seguir existiendo para responder
 * de lo que hizo.
 */
export class UserSelfDeletionException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: USER_SELF_DELETION,
      message: 'An administrator cannot delete their own account',
      error: 'Conflict',
    });
  }
}

/** Ver `LAST_ACTIVE_ADMIN`. */
export class LastActiveAdminException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: LAST_ACTIVE_ADMIN,
      message: 'The system must keep at least one active administrator',
      error: 'Conflict',
    });
  }
}

/** Ver `LAST_USER`. */
export class LastUserException extends ConflictException {
  constructor() {
    super({
      statusCode: HttpStatus.CONFLICT,
      code: LAST_USER,
      message: 'The system must keep at least one account',
      error: 'Conflict',
    });
  }
}

/** Ver `USER_REVOCATION_INCOMPLETE`. */
export class UserRevocationIncompleteException extends InternalServerErrorException {
  constructor() {
    super({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: USER_REVOCATION_INCOMPLETE,
      message:
        'The change was saved, but realtime revocation could not be fully applied. Repeat the request.',
      error: 'Internal Server Error',
    });
  }
}
