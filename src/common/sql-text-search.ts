/**
 * Expresion SQL de un texto sin acentos y en minusculas, para comparar y para
 * ordenar: `José` y `jose` son lo mismo, y `Álvarez` va entre la A y la B y no
 * detras de la Z.
 *
 * Sin la extension `unaccent`, que habria que instalar en la base. Descompone
 * cada letra (`é` -> `e` + acento) y quita los acentos, asi que no depende de la
 * configuracion regional del servidor.
 */
export const folded = (expression: string): string =>
  `LOWER(regexp_replace(normalize(${expression}, NFD), '[\\u0300-\\u036f]', '', 'g'))`;

/** `%`, `_` y `\` buscados como texto, no como comodines de LIKE. */
export const escapeLikePattern = (text: string): string =>
  text.replace(/[\\%_]/g, '\\$&');
