/**
 * Si el proceso corre en produccion.
 *
 * Lo que fuera de ella es comodo (origenes de desarrollo, secretos cortos,
 * PostgreSQL sin cifrar, escuchar en todas las interfaces) alli impide arrancar.
 * Cada regla vive con su variable, en los ficheros de esta carpeta.
 */
export const isProduction = (
  env: Record<string, string | undefined> = process.env,
): boolean => env.NODE_ENV?.trim() === 'production';
