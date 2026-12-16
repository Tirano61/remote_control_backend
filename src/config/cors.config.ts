import { isProduction } from './production';

/**
 * Origenes permitidos, para HTTP y para Socket.IO.
 *
 * Se configuran por variables de entorno para no meter dominios reales en el
 * repositorio, y sin recurrir a `origin: '*'`:
 *
 * - `CORS_ORIGINS`: origenes de la API HTTP.
 * - `SOCKET_IO_CORS_ORIGINS`: origenes del servidor de Socket.IO. Si no se
 *   define, se usan los de `CORS_ORIGINS`, que es lo habitual porque la
 *   aplicacion del tecnico consume ambos desde el mismo origen.
 *
 * Formato: lista separada por comas, por ejemplo
 * `https://soporte.example.com,https://admin.example.com`.
 *
 * Sin ninguna de las dos variables se mantienen los origenes de desarrollo que
 * ya usaba el proyecto, de modo que el comportamiento no cambia.
 *
 * Con `NODE_ENV=production` no hay valor por defecto: `CORS_ORIGINS` es
 * obligatoria, y cada origen tiene que ser `https://` y estar escrito como lo
 * envia el navegador. Uno con barra final no coincidiria nunca, y uno `http://`
 * mandaria el token del tecnico en claro.
 */
export const DEFAULT_DEV_CORS_ORIGINS: readonly string[] = [
  'http://localhost:49371', // puerto del servidor dev Flutter (ajusta)
  'http://127.0.0.1:59074',
  'http://localhost:8080',
  'http://localhost:5678', // otros origenes que uses
];

/**
 * Fuente de las variables. Se inyecta para poder probar sin tocar el proceso.
 * Compatible con `process.env`.
 */
export type CorsEnv = Record<string, string | undefined>;

const parseOrigins = (raw?: string): string[] =>
  (raw ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

const isHttpsOrigin = (origin: string): boolean => {
  // `URL` admite un `*` en el host, pero la comparacion es literal.
  if (origin.includes('*')) return false;

  try {
    const url = new URL(origin);

    return url.protocol === 'https:' && url.origin === origin;
  } catch {
    return false;
  }
};

const readOrigins = (
  name: 'CORS_ORIGINS' | 'SOCKET_IO_CORS_ORIGINS',
  env: CorsEnv,
): string[] => {
  const origins = parseOrigins(env[name]);
  const invalid = isProduction(env)
    ? origins.filter((origin) => !isHttpsOrigin(origin))
    : [];

  if (invalid.length > 0)
    throw new Error(
      `${name}: con NODE_ENV=production cada origen tiene que ser https://dominio, sin ruta ni barra final. No valen: ${invalid.join(', ')}`,
    );

  return origins;
};

/** Origenes de la API HTTP. */
export const resolveHttpCorsOrigins = (
  env: CorsEnv = process.env,
): string[] => {
  const configured = readOrigins('CORS_ORIGINS', env);

  if (configured.length === 0 && isProduction(env))
    throw new Error(
      'CORS_ORIGINS es obligatoria con NODE_ENV=production: los origenes https de la consola web',
    );

  return configured.length > 0 ? configured : [...DEFAULT_DEV_CORS_ORIGINS];
};

/**
 * Origenes del servidor de Socket.IO.
 *
 * Importa sobre todo para el namespace `/technicians`: la aplicacion del tecnico
 * es Flutter Web y puede vivir en un origen distinto al del backend. Las tablets
 * no son un navegador, asi que CORS no las afecta.
 */
export const resolveSocketIoCorsOrigins = (
  env: CorsEnv = process.env,
): string[] => {
  const configured = readOrigins('SOCKET_IO_CORS_ORIGINS', env);

  return configured.length > 0 ? configured : resolveHttpCorsOrigins(env);
};
