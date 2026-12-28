import { ValidateBy, ValidationOptions } from 'class-validator';

/** Longitud maxima del alias, ya recortado, en caracteres Unicode. */
export const DEVICE_ALIAS_MAX_LENGTH = 60;

/**
 * Una linea de texto que se puede mostrar: sin caracteres de control ni de
 * formato (`\p{C}`, que incluye los de direccion bidi y el nulo, que PostgreSQL
 * no admite) y sin separadores de linea. El mismo criterio que `appVersion`.
 */
const PRINTABLE_LINE = /^[^\p{C}\p{Zl}\p{Zp}]*$/u;

/**
 * El alias tal como se guarda: sin espacios en los extremos, y `null` si no
 * queda nada. Los espacios interiores se conservan.
 *
 * Lo aplica el servicio y no un `@Transform`: el `ValidationPipe` global no
 * transforma, asi que el body llega como lo mando el cliente.
 */
export const normalizeDeviceAlias = (alias: string | null): string | null =>
  alias?.trim() || null;

/** `null`, o un texto valido una vez normalizado (vacio: sin alias). */
export const isDeviceAlias = (value: unknown): boolean => {
  if (value === null) return true;
  if (typeof value !== 'string') return false;

  const alias = normalizeDeviceAlias(value) ?? '';

  return (
    [...alias].length <= DEVICE_ALIAS_MAX_LENGTH && PRINTABLE_LINE.test(alias)
  );
};

/** Regla unica del alias, para la tablet y para la administracion. */
export const IsDeviceAlias = (options?: ValidationOptions): PropertyDecorator =>
  ValidateBy(
    {
      name: 'isDeviceAlias',
      validator: {
        validate: isDeviceAlias,
        defaultMessage: () =>
          `alias must be null or a single line of printable text of at most ${DEVICE_ALIAS_MAX_LENGTH} characters`,
      },
    },
    options,
  );
