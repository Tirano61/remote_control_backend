/** Reglas de la contrasena, comunes al alta, al login y a los scripts. */
export const PASSWORD_MIN_LENGTH = 6;

export const PASSWORD_MAX_LENGTH = 50;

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
