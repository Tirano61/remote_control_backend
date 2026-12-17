import type { ConfigService } from '@nestjs/config';
import { isIPv4, isIPv6 } from 'net';
import {
  resolveHttpCorsOrigins,
  resolveSocketIoCorsOrigins,
} from './cors.config';
import {
  buildTypeOrmOptions,
  DATABASE_SYNCHRONIZE_ENV,
} from './database.config';
import {
  ICE_STUN_URLS_ENV,
  ICE_TURN_URLS_ENV,
  resolveIceConfig,
  TURN_AUTH_SECRET_ENV,
  TURN_CREDENTIAL_TTL_SECONDS_ENV,
  TURN_ENABLED_ENV,
} from './ice.config';
import { requireJwtSecret, resolveDeviceJwtExpiresIn } from './jwt.config';
import {
  REMOTE_SESSION_CONNECTING_TTL_MS_ENV,
  REMOTE_SESSION_DISCONNECT_GRACE_MS_ENV,
  REMOTE_SESSION_STARTUP_RECOVERY_MS_ENV,
  resolveRemoteSessionLifecycleConfig,
} from './remote-session-lifecycle.config';
import {
  resolveSocketIoHeartbeatConfig,
  SOCKET_IO_PING_INTERVAL_MS_ENV,
  SOCKET_IO_PING_TIMEOUT_MS_ENV,
} from './socket-io-heartbeat.config';

/**
 * El fichero de variables del servidor (`/etc/teamviewer-propio/backend.env`),
 * comprobado ANTES de arrancar o reiniciar el backend.
 *
 * No repite ninguna regla: llama a las mismas funciones con las que arranca la
 * aplicacion, con `NODE_ENV=production` como hace el servicio. Lo que anade es
 * lo que el arranque no ve: nombres mal escritos (el backend los ignora en
 * silencio), variables que el servicio sustituye, contrasenas de los comandos
 * de consola olvidadas en el servidor, y lineas que systemd y otro lector
 * entenderian distinto.
 *
 * Ningun mensaje lleva el valor de un secreto. Si imprime los origenes CORS y
 * las URL de STUN/TURN, que son publicos.
 *
 * Guia: docs/PRODUCTION_ENVIRONMENT.md.
 */

/** Sin ellas, con `NODE_ENV=production`, el backend no arranca. */
export const REQUIRED_PRODUCTION_VARIABLES: readonly string[] = [
  'DATABASE_URL',
  'JWT_SECRET_KEY',
  'DEVICE_JWT_SECRET',
  'CORS_ORIGINS',
];

/** Vacias o ausentes toman su valor por defecto. */
export const OPTIONAL_PRODUCTION_VARIABLES: readonly string[] = [
  'SOCKET_IO_CORS_ORIGINS',
  'DEVICE_JWT_EXPIRES_IN',
  REMOTE_SESSION_DISCONNECT_GRACE_MS_ENV,
  REMOTE_SESSION_CONNECTING_TTL_MS_ENV,
  REMOTE_SESSION_STARTUP_RECOVERY_MS_ENV,
  SOCKET_IO_PING_INTERVAL_MS_ENV,
  SOCKET_IO_PING_TIMEOUT_MS_ENV,
  ICE_STUN_URLS_ENV,
  TURN_ENABLED_ENV,
  ICE_TURN_URLS_ENV,
  TURN_AUTH_SECRET_ENV,
  TURN_CREDENTIAL_TTL_SECONDS_ENV,
];

/**
 * Las fija la unidad de systemd en `ExecStart`, y ganan al fichero: escritas
 * en el no tienen ningun efecto.
 */
export const SERVICE_FIXED_VARIABLES: readonly string[] = [
  'NODE_ENV',
  'PORT',
  'LISTEN_ADDRESS',
  'TZ',
  'NO_COLOR',
];

/**
 * Las lee el backend, pero en produccion solo admiten su valor por defecto
 * (`DATABASE_SYNCHRONIZE=true` impide arrancar). No hacen falta en el fichero.
 */
export const PRODUCTION_DEFAULT_ONLY_VARIABLES: readonly string[] = [
  DATABASE_SYNCHRONIZE_ENV,
];

/**
 * De los comandos de consola (`bootstrap:admin`, `reset:admin-password`). El
 * backend no las lee, y en el servidor serian una contrasena escrita en un
 * fichero. Se comprueba en `production-environment.spec.ts` que son las de
 * `src/auth`.
 */
export const CONSOLE_ONLY_VARIABLES: readonly string[] = [
  'BOOTSTRAP_ADMIN_EMAIL',
  'BOOTSTRAP_ADMIN_PASSWORD',
  'BOOTSTRAP_ADMIN_FULL_NAME',
  'RESET_ADMIN_EMAIL',
  'RESET_ADMIN_PASSWORD',
];

/** Mayor que esto no es un fichero de variables. */
export const MAX_ENVIRONMENT_FILE_BYTES = 64 * 1024;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Lo que systemd (`EnvironmentFile=`) y `dotenv` leen exactamente igual: sin
 * comillas, `\`, `#`, espacios ni retornos de carro en el valor. Con cualquiera
 * de ellos los dos lectores pueden discrepar (systemd quita comillas y procesa
 * escapes; dotenv corta en el primer `#`), y lo que se comprueba aqui ya no
 * seria lo que recibe el backend. Ningun valor de este fichero los necesita.
 */
const PLAIN_VALUE = /^[^\s'"`\\#]*$/;

/** Lineas que systemd ignora: vacias y comentarios con `#` o `;`. */
const IGNORED_LINE = /^\s*([#;].*)?$/;

export interface ParsedEnvironmentFile {
  readonly values: Readonly<Record<string, string>>;
  /** Lineas que no cumplen el formato. Sin el valor. */
  readonly errors: readonly string[];
  /** Nombres repetidos: vale el ultimo, igual en systemd y en dotenv. */
  readonly duplicates: readonly string[];
}

/**
 * Lee el fichero con reglas estrictas. Una linea que no las cumpla se informa
 * por su numero y su nombre, nunca por su contenido.
 */
export const parseEnvironmentFile = (
  content: string,
): ParsedEnvironmentFile => {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  if (content.charCodeAt(0) === 0xfeff)
    errors.push(
      'The file starts with a byte order mark (BOM): systemd would read it as part of the first name. Save it as UTF-8 without BOM.',
    );

  if (content.includes('\r'))
    errors.push(
      'The file has Windows line endings (CR): systemd would keep the CR in the values. Save it with LF line endings.',
    );

  content
    .replace(/^\uFEFF/, '')
    .split('\n')
    .forEach((raw, index) => {
      const line = raw.replace(/\r$/, '');
      const number = index + 1;

      // En systemd, una `\` al final de un comentario lo continua en la linea
      // siguiente: esa linea, aunque sea NOMBRE=valor, no llegaria al backend.
      if (IGNORED_LINE.test(line) && /\\$/.test(line)) {
        errors.push(
          `Line ${number} is a comment that ends in "\\": systemd would join the next line to it. Remove the "\\".`,
        );
        return;
      }

      if (IGNORED_LINE.test(line)) return;

      const equals = line.indexOf('=');
      const name = equals > 0 ? line.slice(0, equals) : '';

      if (!NAME.test(name)) {
        errors.push(
          /^\s*export\s/.test(line)
            ? `Line ${number}: "export" is not part of the format systemd reads. Write NAME=value.`
            : `Line ${number} is not NAME=value (no spaces around "=", nothing before the name).`,
        );
        return;
      }

      if (!PLAIN_VALUE.test(line.slice(equals + 1))) {
        errors.push(
          `Line ${number} (${name}): the value has spaces, quotes, "\\" or "#", which systemd and other readers take differently. None of these values needs them.`,
        );
        return;
      }

      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
      values[name] = line.slice(equals + 1);
    });

  return { values, errors, duplicates: [...duplicates] };
};

export interface ProductionEnvironmentReport {
  /** El backend no arrancaria, o el fichero no puede quedarse asi. */
  readonly errors: readonly string[];
  /** Arrancaria, pero hay algo que revisar. */
  readonly warnings: readonly string[];
  /** Lo que quedaria en vigor. Sin ningun secreto. */
  readonly summary: readonly string[];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Dominios reservados para ejemplos y pruebas: nunca son el de la consola real. */
const isPlaceholderHost = (host: string): boolean =>
  LOOPBACK_HOSTS.has(host) ||
  /(^|\.)(example\.(com|net|org)|example|invalid|test|localhost)$/.test(host) ||
  isIPv4(host) ||
  isIPv6(host.replace(/^\[|\]$/g, ''));

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Comprueba los valores del fichero como los veria el servicio. `values` es lo
 * que devuelve `parseEnvironmentFile`.
 */
export const checkProductionEnvironment = (
  values: Readonly<Record<string, string>>,
): ProductionEnvironmentReport => {
  const errors: string[] = [];
  const warnings: string[] = [];
  const summary: string[] = [];

  // Lo que hace el servicio: `NODE_ENV=production` gana a lo que diga el fichero.
  const env: Record<string, string | undefined> = {
    ...values,
    NODE_ENV: 'production',
  };

  const attempt = <T>(check: () => T): T | undefined => {
    try {
      return check();
    } catch (error) {
      errors.push(messageOf(error));
      return undefined;
    }
  };

  // --- Nombres ---------------------------------------------------------------

  const known = new Set([
    ...REQUIRED_PRODUCTION_VARIABLES,
    ...OPTIONAL_PRODUCTION_VARIABLES,
    ...PRODUCTION_DEFAULT_ONLY_VARIABLES,
  ]);

  for (const name of Object.keys(values)) {
    if (CONSOLE_ONLY_VARIABLES.includes(name)) {
      if (values[name].trim())
        errors.push(
          `${name} belongs to the console commands, not to the server, and may hold a password: remove it from this file.`,
        );
      else
        warnings.push(
          `${name} belongs to the console commands, not to the server: remove it from this file.`,
        );
    } else if (SERVICE_FIXED_VARIABLES.includes(name))
      warnings.push(
        `${name} has no effect here: the service sets it (systemd unit, ExecStart).`,
      );
    else if (!known.has(name))
      warnings.push(
        `${name} is not a variable of the backend, which ignores it. A typo? Known: docs/PRODUCTION_ENVIRONMENT.md.`,
      );
  }

  // --- PostgreSQL ------------------------------------------------------------

  const database = attempt(() =>
    buildTypeOrmOptions({
      DATABASE_URL: env.DATABASE_URL,
      NODE_ENV: 'production',
      [DATABASE_SYNCHRONIZE_ENV]: env[DATABASE_SYNCHRONIZE_ENV],
    }),
  );

  if (database) {
    const url = new URL(env.DATABASE_URL!.trim());
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const sslmode = url.searchParams.get('sslmode');

    summary.push(
      `DATABASE_URL            set; ${LOOPBACK_HOSTS.has(host) ? 'this machine' : `remote server, TLS with the certificate validated (sslmode=${sslmode})`}; database "${decodeURIComponent(url.pathname.slice(1))}"; schema changes at start: none`,
    );

    if (LOOPBACK_HOSTS.has(host))
      warnings.push(
        'DATABASE_URL points to this machine. Production uses the Neon database.',
      );
    else if (sslmode !== 'verify-full')
      warnings.push(
        `DATABASE_URL has sslmode=${sslmode}: write sslmode=verify-full. "require" validates the certificate today, but the next major version of pg will stop doing it.`,
      );
  }

  // --- JWT -------------------------------------------------------------------

  const config = {
    get: (name: string) => env[name],
  } as unknown as Pick<ConfigService, 'get'>;
  const userSecret = attempt(() => requireJwtSecret('JWT_SECRET_KEY', config));
  const deviceSecret = attempt(() =>
    requireJwtSecret('DEVICE_JWT_SECRET', config),
  );

  // La misma comprobacion que `DeviceJwtStrategy` al arrancar.
  if (userSecret && deviceSecret && userSecret === deviceSecret)
    errors.push('DEVICE_JWT_SECRET debe ser distinto de JWT_SECRET_KEY');
  else if (userSecret && deviceSecret)
    summary.push(
      `JWT_SECRET_KEY          set, ${userSecret.length} characters`,
      `DEVICE_JWT_SECRET       set, ${deviceSecret.length} characters, different from JWT_SECRET_KEY`,
    );

  const deviceExpiry = attempt(() =>
    resolveDeviceJwtExpiresIn(env.DEVICE_JWT_EXPIRES_IN),
  );

  if (deviceExpiry !== undefined)
    summary.push(
      `DEVICE_JWT_EXPIRES_IN   ${String(deviceExpiry)}${env.DEVICE_JWT_EXPIRES_IN?.trim() ? '' : ' (default)'}; technician tokens: 2h (fixed in the code)`,
    );

  // --- CORS ------------------------------------------------------------------

  const httpOrigins = attempt(() => resolveHttpCorsOrigins(env));
  const socketOrigins =
    httpOrigins && attempt(() => resolveSocketIoCorsOrigins(env));

  if (httpOrigins && socketOrigins) {
    summary.push(`CORS_ORIGINS            ${httpOrigins.join(', ')}`);
    summary.push(
      `SOCKET_IO_CORS_ORIGINS  ${env.SOCKET_IO_CORS_ORIGINS?.trim() ? socketOrigins.join(', ') : 'the ones of CORS_ORIGINS'}`,
    );

    for (const origin of new Set([...httpOrigins, ...socketOrigins]))
      if (isPlaceholderHost(new URL(origin).hostname))
        warnings.push(
          `The origin ${origin} is a placeholder, a local name or an address: no real console is served from it, so no browser can use the API with it.`,
        );
  }

  // --- Tiempos ---------------------------------------------------------------

  const heartbeat = attempt(() => resolveSocketIoHeartbeatConfig(env));

  if (heartbeat)
    summary.push(
      `Socket.IO heartbeat     ping every ${heartbeat.pingIntervalMs} ms, timeout ${heartbeat.pingTimeoutMs} ms`,
    );

  const lifecycle = attempt(() => resolveRemoteSessionLifecycleConfig(env));

  if (lifecycle)
    summary.push(
      `Remote sessions         grace ${lifecycle.disconnectGraceMs} ms, CONNECTING ttl ${lifecycle.connectingTtlMs} ms, startup recovery ${lifecycle.startupRecoveryMs} ms`,
    );

  // --- ICE / TURN ------------------------------------------------------------

  const ice = attempt(() => resolveIceConfig(env));

  if (ice) {
    summary.push(
      `ICE_STUN_URLS           ${ice.stunUrls.length === 0 ? 'none' : ice.stunUrls.join(', ')}`,
    );

    if (ice.turn) {
      summary.push(
        `TURN                    enabled: ${ice.turn.urls.join(', ')}; credentials for ${ice.turn.credentialTtlSeconds} s; secret of ${ice.turn.authSecret.length} characters`,
      );

      if (!/^[A-Za-z0-9+/=_-]+$/.test(ice.turn.authSecret))
        warnings.push(
          `${TURN_AUTH_SECRET_ENV} has characters that coturn's render-config.sh refuses (it accepts hexadecimal or base64): generate it with openssl rand -hex 32.`,
        );
    } else {
      const prepared = [ICE_TURN_URLS_ENV, TURN_AUTH_SECRET_ENV].filter(
        (name) => env[name]?.trim(),
      );

      if (prepared.length === 0)
        summary.push('TURN                    disabled');
      else {
        // Con `false` el arranque no las valida: se comprueba ahora como si
        // se activara, para que encenderlo despues no sea la primera prueba.
        try {
          resolveIceConfig({ ...env, [TURN_ENABLED_ENV]: 'true' });
          summary.push(
            'TURN                    disabled; the TURN variables already written would be valid with TURN_ENABLED=true',
          );
        } catch (error) {
          summary.push('TURN                    disabled');
          warnings.push(
            `TURN is disabled, and with TURN_ENABLED=true the backend would not start: ${messageOf(error)}`,
          );
        }
      }
    }
  }

  return { errors, warnings, summary };
};
