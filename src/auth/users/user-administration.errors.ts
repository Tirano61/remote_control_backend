import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  InternalServerErrorException,
} from '@nestjs/common';

/**
 * Codigos de aplicacion de `PATCH /auth/users/:id` y
 * `PATCH /auth/users/:id/password`.
 *
 * Viajan en el campo `code` del cuerpo de error, ademas de lo que Nest pone
 * siempre (`statusCode`, `message`, `error`). Son parte del contrato: el
 * cliente decide por el codigo, nunca por el texto.
 */

/** Un administrador intento desactivar su propia cuenta. */
export const USER_SELF_DEACTIVATION = 'USER_SELF_DEACTIVATION';

/**
 * El cambio (de `isActive` o de la contrasena) quedo CONFIRMADO en PostgreSQL,
 * con el cierre de las sesiones, pero la revocacion en tiempo real no termino
 * de aplicarse. Repetir la misma peticion es seguro y la vuelve a aplicar
 * entera.
 */
export const USER_REVOCATION_INCOMPLETE = 'USER_REVOCATION_INCOMPLETE';

/**
 * `adminPassword` no es la contrasena actual del administrador que hace la
 * peticion. No se cambio nada.
 *
 * `403` y no `401`: el token sigue valido y la sesion del administrador no
 * termina. Un `401` haria que el cliente lo enviara al login por equivocarse
 * al escribir su contrasena.
 */
export const ADMIN_PASSWORD_INVALID = 'ADMIN_PASSWORD_INVALID';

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

/** Ver `ADMIN_PASSWORD_INVALID`. El mensaje no dice nada de la contrasena. */
export class AdminPasswordInvalidException extends ForbiddenException {
  constructor() {
    super({
      statusCode: HttpStatus.FORBIDDEN,
      code: ADMIN_PASSWORD_INVALID,
      message: 'The administrator password is not valid',
      error: 'Forbidden',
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
