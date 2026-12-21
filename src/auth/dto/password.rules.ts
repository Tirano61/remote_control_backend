/** Reglas de la contrasena, comunes al alta, al login y a los scripts. */
export const PASSWORD_MIN_LENGTH = 6;

export const PASSWORD_MAX_LENGTH = 50;

/**
 * Minimo de la contrasena que un administrador pone a otra cuenta
 * (`PATCH /auth/users/:id/password`). Las demas reglas son las de siempre.
 *
 * Solo para esa ruta: el alta y el login siguen con `PASSWORD_MIN_LENGTH`, asi
 * que una cuenta con una contrasena anterior de 6 a 9 caracteres sigue
 * entrando. Es el mismo minimo que exige `bootstrap:admin:production`.
 */
export const ADMIN_SET_PASSWORD_MIN_LENGTH = 10;

/**
 * Mayuscula, minuscula y numero o simbolo.
 *
 * El `^(?![\s\S]{51})` inicial no es una regla de formato: de la longitud ya se
 * ocupa `MaxLength`. Es por seguridad. class-validator ejecuta TODOS los
 * validadores aunque uno falle, y este patron, sin acotar, tarda el cuadrado de
 * la longitud: un `POST /auth/login` con 60 KB de `a` como contrasena dejaba el
 * proceso entero parado 3 s, sin autenticarse.
 *
 * Hasta 50 caracteres acepta exactamente lo mismo que antes.
 */
export const PASSWORD_PATTERN =
  /^(?![\s\S]{51})[\s\S]*?(?:(?=.*\d)|(?=.*\W+))(?![.\n])(?=.*[A-Z])(?=.*[a-z]).*$/;

export const PASSWORD_MESSAGE =
  'The password must have a Uppercase, lowercase letter and a number';
