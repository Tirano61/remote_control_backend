import { isIPv4, isIPv6 } from 'net';

/**
 * Servidores ICE (STUN/TURN) que el backend entrega a los participantes de una
 * sesion remota.
 *
 * NestJS no es un servidor STUN ni TURN: aqui solo se guarda DONDE estan y el
 * secreto con el que se firman las credenciales temporales de TURN, que es el
 * mismo `static-auth-secret` de coturn. Ver docs/ICE_TURN_CONFIGURATION.md.
 *
 * ```text
 * ICE_STUN_URLS                 (vacio)   lista separada por comas
 * TURN_ENABLED                  false     true | false
 * ICE_TURN_URLS                 (vacio)   lista separada por comas
 * TURN_AUTH_SECRET              (vacio)   obligatorio con TURN_ENABLED=true
 * TURN_CREDENTIAL_TTL_SECONDS   3600
 * ```
 *
 * Sin ninguna variable la configuracion queda vacia, que es lo que los clientes
 * usan hoy (`iceServers: []`).
 *
 * `TURN_ENABLED` es explicito a proposito: con `false` las otras variables de
 * TURN ni se validan ni se usan, asi que se puede desactivar el relay sin borrar
 * el resto y una configuracion a medias nunca llega a un cliente. Con `true`
 * tienen que estar todas bien o la aplicacion no arranca.
 *
 * Los mensajes de error nombran la variable y, en las listas, la posicion del
 * elemento, pero NO repiten el valor: en una URL mal escrita puede haber una
 * credencial (`turn:usuario:clave@host`), y el secreto no debe salir nunca.
 */
export interface TurnConfig {
  /** Nunca vacia. */
  urls: readonly string[];

  /** Secreto compartido con coturn. No sale del proceso. */
  authSecret: string;

  /** Vigencia de cada credencial emitida. */
  credentialTtlSeconds: number;
}

export interface IceConfig {
  stunUrls: readonly string[];

  /** `null`: TURN deshabilitado. */
  turn: TurnConfig | null;
}

/** Fuente de las variables. Compatible con `process.env`. */
export type IceEnv = Record<string, string | undefined>;

export const ICE_STUN_URLS_ENV = 'ICE_STUN_URLS';
export const ICE_TURN_URLS_ENV = 'ICE_TURN_URLS';
export const TURN_ENABLED_ENV = 'TURN_ENABLED';
export const TURN_AUTH_SECRET_ENV = 'TURN_AUTH_SECRET';
export const TURN_CREDENTIAL_TTL_SECONDS_ENV = 'TURN_CREDENTIAL_TTL_SECONDS';

/**
 * Secretos con los que `TURN_AUTH_SECRET` no puede coincidir. El de TURN vive
 * tambien en el servidor coturn: compartirlo con los JWT permitiria firmar
 * tokens de usuario o de dispositivo a quien tuviera acceso a ese servidor.
 */
const JWT_SECRET_ENVS = ['JWT_SECRET_KEY', 'DEVICE_JWT_SECRET'] as const;

/** Todas las variables que lee `resolveIceConfig`. */
export const ICE_CONFIG_ENVS: readonly string[] = [
  ICE_STUN_URLS_ENV,
  ICE_TURN_URLS_ENV,
  TURN_ENABLED_ENV,
  TURN_AUTH_SECRET_ENV,
  TURN_CREDENTIAL_TTL_SECONDS_ENV,
  ...JWT_SECRET_ENVS,
];

/** Token de inyeccion de la configuracion ya validada. */
export const ICE_CONFIG = Symbol('ICE_CONFIG');

/**
 * Una hora. coturn comprueba el vencimiento al crear la asignacion y no en sus
 * renovaciones (medido, ver docs/ICE_TURN_CONFIGURATION.md), asi que la vigencia
 * tiene que cubrir desde que se pide la configuracion hasta que se negocia, no la
 * asistencia entera. Cuanto mas corta, menos sirve una credencial emitida justo
 * antes de una revocacion.
 */
export const DEFAULT_TURN_CREDENTIAL_TTL_SECONDS = 3_600;

/**
 * Minimo 5 minutos: por debajo, la diferencia de reloj entre el backend y coturn
 * y los reintentos de una recuperacion empiezan a comerse la vigencia. Maximo 24
 * horas: no hay forma de revocar una credencial suelta en coturn.
 */
export const TURN_CREDENTIAL_TTL_MIN_SECONDS = 300;
export const TURN_CREDENTIAL_TTL_MAX_SECONDS = 86_400;

/**
 * Cualquiera que reciba una credencial tiene un par (username, HMAC) con el que
 * probar secretos sin conexion: uno corto se encuentra.
 */
export const TURN_AUTH_SECRET_MIN_LENGTH = 32;

/** Cada URL es un servidor mas que el cliente sondea en cada negociacion. */
export const ICE_URLS_MAX = 8;

const STUN_URL = /^stuns?:(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/;
const TURN_URL =
  /^turns?:(\[[^\]]+\]|[^:[\]?]+)(?::(\d{1,5}))?(?:\?transport=(?:udp|tcp))?$/;

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** IPv6 entre corchetes, IPv4 o nombre DNS. Sin usuario, ruta ni espacios. */
const isHost = (host: string): boolean => {
  if (host.startsWith('[')) return isIPv6(host.slice(1, -1));

  if (isIPv4(host)) return true;

  const labels = host.split('.');

  return (
    host.length <= 253 &&
    labels.every((label) => DNS_LABEL.test(label)) &&
    // `999.1.1.1` no es una IPv4, pero tampoco un nombre.
    !/^\d+$/.test(labels[labels.length - 1])
  );
};

const isPort = (port: string | undefined): boolean =>
  port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);

const readUrls = (
  env: IceEnv,
  name: string,
  pattern: RegExp,
  format: string,
): string[] => {
  const urls = (env[name] ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0);

  urls.forEach((url, index) => {
    const match = pattern.exec(url);

    if (!match || !isHost(match[1]) || !isPort(match[2]))
      throw new Error(
        `${name}: el elemento ${index + 1} no es una URL valida (formato: ${format})`,
      );
  });

  const unique = [...new Set(urls)];

  if (unique.length > ICE_URLS_MAX)
    throw new Error(`${name} admite como maximo ${ICE_URLS_MAX} URLs`);

  return unique;
};

const readEnabled = (env: IceEnv): boolean => {
  const raw = env[TURN_ENABLED_ENV]?.trim().toLowerCase();

  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;

  throw new Error(`${TURN_ENABLED_ENV} debe ser "true" o "false"`);
};

const readAuthSecret = (env: IceEnv): string => {
  const secret = env[TURN_AUTH_SECRET_ENV] ?? '';

  if (!secret.trim())
    throw new Error(
      `${TURN_AUTH_SECRET_ENV} es obligatorio con ${TURN_ENABLED_ENV}=true`,
    );

  // No se recorta: coturn firmaria con el valor tal cual y las dos partes
  // calcularian firmas distintas sin que nada lo dijera.
  if (!/^[\x21-\x7e]+$/.test(secret))
    throw new Error(
      `${TURN_AUTH_SECRET_ENV} solo admite caracteres ASCII imprimibles, sin espacios`,
    );

  if (secret.length < TURN_AUTH_SECRET_MIN_LENGTH)
    throw new Error(
      `${TURN_AUTH_SECRET_ENV} debe tener al menos ${TURN_AUTH_SECRET_MIN_LENGTH} caracteres`,
    );

  for (const name of JWT_SECRET_ENVS)
    if (secret === env[name])
      throw new Error(`${TURN_AUTH_SECRET_ENV} debe ser distinto de ${name}`);

  return secret;
};

const readTtlSeconds = (env: IceEnv): number => {
  const raw = env[TURN_CREDENTIAL_TTL_SECONDS_ENV]?.trim();

  if (!raw) return DEFAULT_TURN_CREDENTIAL_TTL_SECONDS;

  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;

  if (
    !(
      value >= TURN_CREDENTIAL_TTL_MIN_SECONDS &&
      value <= TURN_CREDENTIAL_TTL_MAX_SECONDS
    )
  )
    throw new Error(
      `${TURN_CREDENTIAL_TTL_SECONDS_ENV} debe ser un numero entero de segundos entre ${TURN_CREDENTIAL_TTL_MIN_SECONDS} y ${TURN_CREDENTIAL_TTL_MAX_SECONDS}`,
    );

  return value;
};

const readTurn = (env: IceEnv): TurnConfig => {
  const urls = readUrls(
    env,
    ICE_TURN_URLS_ENV,
    TURN_URL,
    'turn:host[:puerto][?transport=udp|tcp] o turns:...',
  );

  if (urls.length === 0)
    throw new Error(
      `${ICE_TURN_URLS_ENV} es obligatorio con ${TURN_ENABLED_ENV}=true`,
    );

  return {
    urls,
    authSecret: readAuthSecret(env),
    credentialTtlSeconds: readTtlSeconds(env),
  };
};

/**
 * Configuracion validada. Lanza un error con el nombre de la variable cuando un
 * valor no es valido, y la aplicacion no arranca: una sola URL mal formada hace
 * que `new RTCPeerConnection(...)` falle en el navegador y rompa incluso las
 * sesiones que no necesitan relay.
 */
export const resolveIceConfig = (env: IceEnv = process.env): IceConfig => ({
  stunUrls: readUrls(
    env,
    ICE_STUN_URLS_ENV,
    STUN_URL,
    'stun:host[:puerto] o stuns:host[:puerto]',
  ),
  turn: readEnabled(env) ? readTurn(env) : null,
});
