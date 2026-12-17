import { createHash } from 'crypto';
import { parse as parseDotEnv } from 'dotenv';
import { lstatSync, readFileSync, Stats } from 'fs';
import { resolve } from 'path';
import { TLSSocket } from 'tls';
import { buildTypeOrmOptions } from '../../config/database.config';

/** Codigos de salida de `npm run db:bootstrap:production`. */
export const EXIT_OK = 0;
/** Una comprobacion fallo o algo no se pudo hacer: no se cambio nada. */
export const EXIT_REFUSED = 1;
/** La base no esta vacia (o el esquema ya existe): no se cambio nada. */
export const EXIT_NOT_EMPTY = 3;
/** `--verify` (o la verificacion tras crear) encontro diferencias. */
export const EXIT_VERIFICATION_FAILED = 4;

/** Una condicion que no se cumple. Detiene el comando antes de cambiar nada. */
export class SchemaBootstrapError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT_REFUSED,
  ) {
    super(message);
    this.name = 'SchemaBootstrapError';
  }
}

/**
 * Variables del proceso con las que `pg` completa o cambia una conexion. El
 * comando lee la conexion SOLO del fichero que recibe: si alguna existe, no se
 * sabe con certeza a que base se conectaria.
 */
export const AMBIENT_CONNECTION_VARIABLES = [
  'DATABASE_URL',
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGOPTIONS',
  'PGSSLMODE',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
] as const;

export const assertNoAmbientConnection = (
  env: Readonly<Record<string, string | undefined>>,
): void => {
  const defined = AMBIENT_CONNECTION_VARIABLES.filter((name) =>
    env[name]?.trim(),
  );

  if (defined.length > 0)
    throw new SchemaBootstrapError(
      `This process already has ${defined.join(', ')} in its environment. The command takes the connection only from the file it is given, so it does not run while another one could apply: remove ${defined.length === 1 ? 'that variable' : 'those variables'} from this terminal and run it again.`,
    );
};

export interface EnvFile {
  /** Ruta absoluta, ya comprobada. */
  readonly path: string;
  readonly values: Readonly<Record<string, string>>;
}

const MAX_ENV_FILE_BYTES = 64 * 1024;

/**
 * Lee un fichero de variables SIN tocar `process.env`: lo que contiene solo
 * existe en el objeto devuelto. Nada de lo que ya tenga el proceso se
 * sobreescribe, y nada de lo que lea el comando sale del fichero indicado.
 */
export const loadEnvFile = (path: string, description: string): EnvFile => {
  const absolute = resolve(path);
  let stats: Stats;

  try {
    stats = lstatSync(absolute);
  } catch {
    throw new SchemaBootstrapError(
      `The ${description} file does not exist: ${absolute}`,
    );
  }

  if (stats.isSymbolicLink())
    throw new SchemaBootstrapError(
      `The ${description} file is a symbolic link. Give the path of the file itself: ${absolute}`,
    );

  if (!stats.isFile())
    throw new SchemaBootstrapError(
      `The ${description} path is not a file: ${absolute}`,
    );

  if (stats.size > MAX_ENV_FILE_BYTES)
    throw new SchemaBootstrapError(
      `The ${description} file is larger than ${MAX_ENV_FILE_BYTES} bytes; it is not an environment file: ${absolute}`,
    );

  return { path: absolute, values: parseDotEnv(readFileSync(absolute)) };
};

export const readDatabaseUrl = (file: EnvFile, description: string): string => {
  const url = file.values.DATABASE_URL?.trim();

  if (!url) {
    const names = Object.keys(file.values);

    throw new SchemaBootstrapError(
      `The ${description} file does not define DATABASE_URL (${names.length > 0 ? `it defines ${names.join(', ')}` : 'it defines no variable'}): ${file.path}`,
    );
  }

  return url;
};

/** Lo que identifica una base sin revelar credenciales ni el host completo. */
export interface DatabaseTarget {
  /** Secreta: nunca se imprime. */
  readonly url: string;
  readonly database: string;
  readonly port: number;
  /** Host sin el sufijo `-pooler` de Neon: el mismo endpoint por las dos vias. */
  readonly endpoint: string;
  readonly pooled: boolean;
  readonly loopback: boolean;
  /** Descripcion que se puede imprimir. */
  readonly label: string;
  /** Huella de `endpoint:puerto/base`. */
  readonly fingerprint: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Bases propias del servidor: la de la aplicacion nunca es una de ellas. */
const MAINTENANCE_DATABASES = new Set(['postgres', 'template0', 'template1']);

/**
 * Parametros admitidos en la URL. Los demas pueden cambiar el servidor (`host`),
 * el esquema (`options=-c search_path=...`) o la validacion del certificado
 * (`uselibpqcompat`), y entonces lo que se comprueba ya no es lo que se usa.
 */
const ALLOWED_URL_PARAMETERS = [
  'sslmode',
  'channel_binding',
  'sslrootcert',
  'connect_timeout',
];

const NEON_DOMAIN = '.neon.tech';
const NEON_POOLER_SUFFIX = '-pooler';

export const fingerprint = (value: string): string =>
  createHash('sha256')
    .update(`rc-schema-bootstrap:${value}`)
    .digest('hex')
    .slice(0, 12);

const hostOf = (url: URL): string =>
  url.hostname.replace(/^\[|\]$/g, '').toLowerCase();

/**
 * Los fragmentos de una URL que no pueden aparecer en la salida: ella misma, el
 * usuario, la contrasena y el host (y, en Neon, el identificador del endpoint).
 * Funciona aunque la URL no sea valida, para poder ocultarla incluso entonces.
 */
export const connectionSecrets = (url: string): string[] => {
  const secrets = [url];
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    return secrets;
  }

  const decode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const host = hostOf(parsed);

  secrets.push(
    parsed.username,
    decode(parsed.username),
    parsed.password,
    decode(parsed.password),
    host,
  );

  if (host.endsWith(NEON_DOMAIN)) {
    const label = host.split('.')[0];

    secrets.push(label, label.replace(/-pooler$/, ''));
  }

  return secrets.filter((secret) => secret.length >= 3);
};

/**
 * Valida la URL de una de las dos bases y describe su destino.
 *
 * El TLS se juzga con la misma regla con la que arranca el backend en
 * produccion (`buildTypeOrmOptions` con `NODE_ENV=production`): fuera de esta
 * maquina, cifrado y validando el certificado.
 */
export const parseDatabaseTarget = (
  url: string,
  description: string,
): DatabaseTarget => {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file is not a connection URL (postgresql://user:password@host/database).`,
    );
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol))
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file is not a PostgreSQL URL.`,
    );

  const unexpected = [...parsed.searchParams.keys()].filter(
    (name) => !ALLOWED_URL_PARAMETERS.includes(name),
  );

  if (unexpected.length > 0)
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file has parameters this command does not accept: ${unexpected.join(', ')}. Only ${ALLOWED_URL_PARAMETERS.join(', ')} are allowed: the others can change the server, the schema or the certificate check.`,
    );

  const host = hostOf(parsed);

  if (!host)
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file does not name a server.`,
    );

  let database: string;

  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    database = '';
  }

  if (!database)
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file does not name a database: without one, PostgreSQL uses the one called like the user.`,
    );

  if (MAINTENANCE_DATABASES.has(database))
    throw new SchemaBootstrapError(
      `The DATABASE_URL of the ${description} file points to "${database}", a database of the server itself, not the application's.`,
    );

  try {
    buildTypeOrmOptions({ DATABASE_URL: url, NODE_ENV: 'production' });
  } catch (error) {
    throw new SchemaBootstrapError(
      `The ${description} connection does not meet the production TLS rule: ${(error as Error).message}`,
    );
  }

  const port = parsed.port ? Number(parsed.port) : 5432;
  const loopback = LOOPBACK_HOSTS.has(host);
  const [first, ...rest] = host.split('.');
  const neon = host.endsWith(NEON_DOMAIN);
  const pooled = neon && first.endsWith(NEON_POOLER_SUFFIX);
  const endpointLabel = pooled
    ? first.slice(0, -NEON_POOLER_SUFFIX.length)
    : first;
  const endpoint = [endpointLabel, ...rest].join('.');

  const label = neon
    ? `Neon ${rest.join('.')}, endpoint ${endpointLabel.slice(0, 3)}...${endpointLabel.slice(-4)}, ${pooled ? 'pooled' : 'direct'} connection`
    : loopback
      ? `this computer (loopback), port ${port}`
      : `server #${fingerprint(host)}, port ${port}`;

  return {
    url,
    database,
    port,
    endpoint,
    pooled,
    loopback,
    label,
    fingerprint: fingerprint(`${endpoint}:${port}/${database}`),
  };
};

/**
 * Las dos URL llevan a la misma base sin necesidad de conectar: misma cadena, o
 * mismo endpoint (directo o por el pooler de Neon), puerto y base.
 */
export const sameDatabaseOffline = (
  a: DatabaseTarget,
  b: DatabaseTarget,
): boolean =>
  a.url === b.url ||
  (a.endpoint === b.endpoint && a.port === b.port && a.database === b.database);

/** Sustituye cada secreto, del mas largo al mas corto, en todo lo que se imprime. */
export const createRedactor = (
  secrets: readonly string[],
): ((text: string) => string) => {
  const ordered = [...new Set(secrets)]
    .filter((secret) => secret.length >= 3)
    .sort((a, b) => b.length - a.length);

  return (text) =>
    ordered.reduce(
      (result, secret) => result.split(secret).join('[redacted]'),
      text,
    );
};

/** Como viaja de verdad la conexion ya abierta. */
export interface Transport {
  readonly encrypted: boolean;
  /** El certificado del servidor se valido contra una CA de confianza. */
  readonly authorized: boolean;
  readonly protocol: string | null;
}

export const describeTransport = (socket: unknown): Transport =>
  socket instanceof TLSSocket
    ? {
        encrypted: true,
        authorized: socket.authorized,
        protocol: socket.getProtocol(),
      }
    : { encrypted: false, authorized: false, protocol: null };

/**
 * La URL ya paso la regla de TLS; esto mira el socket abierto. Igual que el
 * backend, en esta maquina no exige cifrado.
 */
export const assertTransport = (
  target: DatabaseTarget,
  transport: Transport,
  description: string,
): void => {
  if (target.loopback || (transport.encrypted && transport.authorized)) return;

  throw new SchemaBootstrapError(
    transport.encrypted
      ? `The ${description} connection is encrypted but the server certificate was not validated.`
      : `The ${description} connection is not encrypted.`,
  );
};

export const describeTransportForHumans = (
  target: DatabaseTarget,
  transport: Transport,
): string =>
  transport.encrypted
    ? `encrypted (${transport.protocol ?? 'TLS'}), server certificate ${transport.authorized ? 'validated' : 'NOT validated'}`
    : target.loopback
      ? 'not encrypted (allowed only on this computer)'
      : 'not encrypted';
