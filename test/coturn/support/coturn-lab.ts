import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { promisify } from 'util';
import { TurnServer, TurnTransport } from './turn-client';

const run = promisify(execFile);

/**
 * Laboratorio de coturn (`infra/coturn/lab/compose.yaml`) manejado desde las
 * pruebas: levanta la imagen y la configuracion de PRODUCCION en una red aislada,
 * la cambia entre grupos de pruebas y lee sus registros y metricas.
 *
 * ```text
 * COTURN_LAB_DOCKER    orden de Docker, separada por espacios    docker
 * COTURN_LAB_REPO      ruta del repositorio vista por Docker     (cwd)
 * COTURN_LAB_ADDRESS   direccion donde publicar los puertos      127.0.0.1
 * ```
 *
 * Las tres solo hacen falta cuando Docker no corre en esta maquina tal cual, por
 * ejemplo en una distro WSL. Ver infra/coturn/README.md.
 */
export interface LabVariant {
  /** Por defecto, el secreto de la ejecucion (`CoturnLab.secret`). */
  secret?: string;
  previousSecret?: string;
  relayIp?: string;
  externalIp?: string;
  userQuota?: number;
  totalQuota?: number;
  maxBps?: number;
  /** Excepcion a la politica de destinos. `none`: la de produccion a secas. */
  allowedPeers?: string;
  /** Directivas de coturn anadidas al final, separadas por comas. */
  extraDirectives?: string;
}

/** Direcciones de los contenedores: ver lab/compose.yaml. */
export const LAB = {
  realm: 'turn.lab.test',
  coturn: '203.0.113.10',
  coturnInternal: '10.77.0.10',
  peerPublic: { address: '203.0.113.20', port: 3480 },
  peerInternal: { address: '10.77.0.20', port: 3480 },
  relayPorts: [49152, 50175],
} as const;

const PORTS: Record<TurnTransport, number> = {
  udp: 3478,
  tcp: 3478,
  tls: 5349,
};

export class CoturnLab {
  readonly address = process.env.COTURN_LAB_ADDRESS?.trim() || '127.0.0.1';

  /** Nuevo en cada ejecucion. */
  readonly secret = randomBytes(32).toString('hex');

  /** Registros de los contenedores ya sustituidos, para revisarlos al final. */
  private readonly previousLogs: string[] = [];
  private readonly command = (
    process.env.COTURN_LAB_DOCKER?.trim() || 'docker'
  ).split(/\s+/);
  private readonly compose = [
    'compose',
    '-f',
    `${(process.env.COTURN_LAB_REPO?.trim() || process.cwd()).replace(/\\/g, '/')}/infra/coturn/lab/compose.yaml`,
  ];
  private env: Record<string, string> = this.environment({});
  ca = '';

  /** Crea coturn de nuevo con otra configuracion. Los peers no se tocan. */
  async up(variant: LabVariant = {}): Promise<void> {
    await this.keepLogs();
    this.env = this.environment(variant);
    await this.docker(
      'up',
      '-d',
      '--wait',
      '--wait-timeout',
      '60',
      '--force-recreate',
      'coturn',
    );
    await this.docker('up', '-d', '--wait', '--no-recreate');
    this.ca = await this.exec('cat', '/etc/coturn/tls/ca.pem');
  }

  async down(): Promise<void> {
    await this.docker('down', '--volumes', '--timeout', '1');
  }

  /** `stop`, `start`, `pause` o `unpause` sobre coturn. */
  async service(action: string): Promise<void> {
    await this.docker(action, 'coturn');
  }

  /**
   * Senal a coturn DESDE DENTRO del contenedor, como en produccion: `docker kill
   * -s` anularia su politica de reinicio (docs/COTURN_OPERATIONS.md).
   */
  async signal(name: 'USR1' | 'USR2'): Promise<void> {
    await this.exec('sh', '-c', `kill -${name} 1`);
  }

  exec(...command: string[]): Promise<string> {
    return this.docker('exec', '-T', 'coturn', ...command);
  }

  /** Registros de todos los coturn de esta ejecucion. */
  async logs(): Promise<string> {
    return [...this.previousLogs, await this.currentLogs()].join('\n');
  }

  currentLogs(): Promise<string> {
    return this.docker('logs', '--no-color', '--no-log-prefix', 'coturn');
  }

  async state(): Promise<{ status: string; exitCode: number }> {
    const output = await this.docker('ps', '-a', '--format', 'json', 'coturn');
    const { State, ExitCode } = JSON.parse(output) as {
      State: string;
      ExitCode: number;
    };
    return { status: State, exitCode: ExitCode };
  }

  /** Suma de las series de una metrica (o solo de las que llevan `label`). */
  async metric(name: string, label = ''): Promise<number> {
    const body = await this.exec(
      'bash',
      '-c',
      'exec 3<>/dev/tcp/127.0.0.1/9641; printf "GET /metrics HTTP/1.0\\r\\n\\r\\n" >&3; cat <&3',
    );

    return body
      .split('\n')
      .filter(
        (line) =>
          new RegExp(`^${name}(\\{| )`).test(line) && line.includes(label),
      )
      .reduce((sum, line) => sum + Number(line.split(' ').pop()), 0);
  }

  /** Asignaciones vivas, por el transporte del cliente (TLS cuenta como tcp). */
  allocations(protocol?: 'udp' | 'tcp'): Promise<number> {
    return this.metric(
      'turn_total_allocations',
      protocol && `protocol="${protocol}"`,
    );
  }

  /** Bytes por las interfaces de red de coturn (no cuenta el loopback). */
  async networkBytes(): Promise<{ received: number; sent: number }> {
    const output = await this.exec('cat', '/proc/net/dev');
    const rows = output
      .split('\n')
      .filter((line) => /^\s*eth\d+:/.test(line))
      .map((line) => line.split(':')[1].trim().split(/\s+/).map(Number));

    return {
      received: rows.reduce((sum, row) => sum + row[0], 0),
      sent: rows.reduce((sum, row) => sum + row[8], 0),
    };
  }

  server(transport: TurnTransport): TurnServer {
    return {
      host: this.address,
      port: PORTS[transport],
      transport,
      // El certificado es para el nombre, no para la direccion del laboratorio.
      tls: { servername: LAB.realm, ca: this.ca },
    };
  }

  /** Lo que recibiria el backend en ICE_STUN_URLS / ICE_TURN_URLS. */
  backendEnv(secret = this.secret): Record<string, string> {
    return {
      ICE_STUN_URLS: `stun:${this.address}:3478`,
      TURN_ENABLED: 'true',
      ICE_TURN_URLS: [
        `turn:${this.address}:3478?transport=udp`,
        `turn:${this.address}:3478?transport=tcp`,
        `turns:${LAB.realm}:5349?transport=tcp`,
      ].join(','),
      TURN_AUTH_SECRET: secret,
      TURN_CREDENTIAL_TTL_SECONDS: '3600',
    };
  }

  private async keepLogs(): Promise<void> {
    const logs = await this.currentLogs().catch(() => '');
    if (logs) this.previousLogs.push(logs);
  }

  private environment(variant: LabVariant): Record<string, string> {
    return {
      COTURN_UID: '4321',
      COTURN_GID: '4321',
      TURN_LISTENING_IP: LAB.coturn,
      LAB_BIND_ADDRESS: this.address,
      LAB_TURN_AUTH_SECRET: variant.secret ?? this.secret,
      LAB_TURN_AUTH_SECRET_PREVIOUS: variant.previousSecret ?? '',
      LAB_TURN_RELAY_IP: variant.relayIp ?? '',
      LAB_TURN_EXTERNAL_IP: variant.externalIp ?? '',
      LAB_TURN_USER_QUOTA: String(variant.userQuota ?? 40),
      LAB_TURN_TOTAL_QUOTA: String(variant.totalQuota ?? 400),
      LAB_TURN_MAX_BPS: String(variant.maxBps ?? 1_500_000),
      LAB_ALLOWED_PEERS: variant.allowedPeers ?? '203.0.113.0-203.0.113.255',
      LAB_EXTRA_DIRECTIVES: variant.extraDirectives ?? '',
    };
  }

  /**
   * El secreto llega a Compose por su entorno, nunca en la linea de ordenes.
   * `WSLENV` es la lista de variables que `wsl.exe` deja pasar a la distro; en
   * los demas casos no la lee nadie.
   */
  private async docker(...args: string[]): Promise<string> {
    const [file, ...prefix] = this.command;
    const { stdout, stderr } = await run(
      file,
      [...prefix, ...this.compose, ...args],
      {
        env: {
          ...process.env,
          ...this.env,
          WSLENV: Object.keys(this.env).join(':'),
        },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 90_000,
      },
    );

    return args[0] === 'logs' ? stdout + stderr : stdout;
  }
}
