import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { BOOTSTRAP_ADMIN_ENV_KEYS } from '../auth/bootstrap-admin';
import { RESET_ADMIN_PASSWORD_ENV_KEYS } from '../auth/reset-admin-password';
import {
  EXIT_ENVIRONMENT_INVALID,
  EXIT_ENVIRONMENT_OK,
  EXIT_ENVIRONMENT_USAGE,
  runProductionEnvironmentCheck,
} from './check-production-environment';
import {
  checkProductionEnvironment,
  CONSOLE_ONLY_VARIABLES,
  OPTIONAL_PRODUCTION_VARIABLES,
  parseEnvironmentFile,
  PRODUCTION_DEFAULT_ONLY_VARIABLES,
  REQUIRED_PRODUCTION_VARIABLES,
  SERVICE_FIXED_VARIABLES,
} from './production-environment';

/**
 * El fichero de variables del VPS, comprobado como lo veria el servicio.
 * Ningun secreto de estas pruebas puede aparecer en lo que se imprime.
 */
const USER_SECRET = 'a'.repeat(31) + 'User-Secret-0123456789abcdef';
const DEVICE_SECRET = 'b'.repeat(31) + 'Device-Secret-0123456789abc';
const TURN_SECRET = 'c'.repeat(32) + '0123456789abcdef';
const DB_PASSWORD = 'Db-Password-9f3kQ';
const DATABASE_URL = `postgresql://app_owner:${DB_PASSWORD}@ep-quiet-sky-a1b2c3d4-pooler.c-2.us-east-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require`;
const SECRETS = [USER_SECRET, DEVICE_SECRET, TURN_SECRET, DB_PASSWORD];

const valid: Record<string, string> = {
  DATABASE_URL,
  JWT_SECRET_KEY: USER_SECRET,
  DEVICE_JWT_SECRET: DEVICE_SECRET,
  CORS_ORIGINS: 'https://console.soporte-remoto.com.ar',
};

const fileOf = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n') + '\n';

const check = (values: Record<string, string>) =>
  checkProductionEnvironment(values);

const printed = (report: ReturnType<typeof check>): string =>
  [...report.errors, ...report.warnings, ...report.summary].join('\n');

describe('parseEnvironmentFile', () => {
  it('lee NOMBRE=valor, y salta lineas vacias y comentarios # o ;', () => {
    const file = parseEnvironmentFile(
      '# comentario\n\n; otro\nA=1\nB=\nC=https://x.example.net,https://y.example.net\n',
    );

    expect(file.errors).toEqual([]);
    expect(file.values).toEqual({
      A: '1',
      B: '',
      C: 'https://x.example.net,https://y.example.net',
    });
  });

  it.each([
    ['export A=1', /"export"/],
    ['A = 1', /not NAME=value/],
    [' A=1', /not NAME=value/],
    ['A-B=1', /not NAME=value/],
    ['solo texto', /not NAME=value/],
    ["A='1'", /spaces, quotes/],
    ['A="1"', /spaces, quotes/],
    ['A=1 # comentario', /spaces, quotes/],
    ['A=va#lor', /spaces, quotes/],
    ['A=con espacio', /spaces, quotes/],
    ['A=barra\\invertida', /spaces, quotes/],
  ])(
    'rechaza lo que systemd y dotenv leerian distinto: %s',
    (line, message) => {
      const file = parseEnvironmentFile(`${line}\n`);

      expect(file.errors).toHaveLength(1);
      expect(file.errors[0]).toMatch(message);
      expect(file.values).toEqual({});
    },
  );

  it('rechaza finales de linea de Windows y la marca BOM', () => {
    expect(parseEnvironmentFile('A=1\r\nB=2\r\n').errors[0]).toMatch(
      /Windows line endings/,
    );
    expect(parseEnvironmentFile('\uFEFFA=1\n').errors[0]).toMatch(/BOM/);
  });

  it('rechaza un comentario que acaba en \\: systemd le uniria la linea siguiente', () => {
    const file = parseEnvironmentFile('# ver la guia \\\nCORS_ORIGINS=x\n');

    expect(file.errors).toEqual([
      expect.stringMatching(/^Line 1 is a comment that ends in "\\"/),
    ]);
  });

  it('avisa de los nombres repetidos: vale el ultimo', () => {
    const file = parseEnvironmentFile('A=1\nA=2\n');

    expect(file.duplicates).toEqual(['A']);
    expect(file.values.A).toBe('2');
  });

  it('ningun error repite el valor de la linea', () => {
    const file = parseEnvironmentFile(
      `JWT_SECRET_KEY="${USER_SECRET}"\nDATABASE_URL=${DATABASE_URL} #x\n`,
    );

    expect(file.errors).toHaveLength(2);
    for (const secret of SECRETS)
      expect(file.errors.join('\n')).not.toContain(secret);
  });
});

describe('checkProductionEnvironment', () => {
  it('lo minimo y correcto: arrancaria, sin avisos, y el resumen no lleva secretos', () => {
    const report = check(valid);

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.summary.join('\n')).toMatch(/sslmode=verify-full/);
    expect(report.summary.join('\n')).toMatch(/TURN +disabled/);
    for (const secret of SECRETS) expect(printed(report)).not.toContain(secret);
  });

  it('sin nada: las cuatro obligatorias, cada una con su nombre', () => {
    const report = check({});

    expect(report.errors).toHaveLength(4);
    for (const name of REQUIRED_PRODUCTION_VARIABLES)
      expect(report.errors.join('\n')).toContain(name);
  });

  it('secretos JWT cortos, o iguales: no arrancaria', () => {
    expect(
      check({ ...valid, JWT_SECRET_KEY: 'MySupersecretKey_123456' }).errors,
    ).toEqual([expect.stringMatching(/JWT_SECRET_KEY .*32/)]);
    expect(check({ ...valid, DEVICE_JWT_SECRET: USER_SECRET }).errors).toEqual([
      'DEVICE_JWT_SECRET debe ser distinto de JWT_SECRET_KEY',
    ]);
  });

  it('PostgreSQL: sin TLS no arrancaria; con require, aviso; en esta maquina, aviso', () => {
    const without = DATABASE_URL.replace(/\?.*$/, '');

    expect(check({ ...valid, DATABASE_URL: without }).errors).toEqual([
      expect.stringMatching(/verify-full/),
    ]);
    expect(
      check({
        ...valid,
        DATABASE_URL: DATABASE_URL.replace('verify-full', 'require'),
      }).warnings,
    ).toEqual([
      expect.stringMatching(/sslmode=require: write sslmode=verify-full/),
    ]);
    expect(
      check({
        ...valid,
        DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/app',
      }).warnings,
    ).toEqual([expect.stringMatching(/points to this machine/)]);
    expect(check({ ...valid, DATABASE_SYNCHRONIZE: 'true' }).errors).toEqual([
      expect.stringMatching(/DATABASE_SYNCHRONIZE=true/),
    ]);
    expect(check({ ...valid, DATABASE_SYNCHRONIZE: 'false' }).warnings).toEqual(
      [],
    );
  });

  it('CORS: http no arrancaria; un dominio de ejemplo o reservado, aviso', () => {
    expect(
      check({ ...valid, CORS_ORIGINS: 'http://console.soporte.com.ar' }).errors,
    ).toEqual([expect.stringMatching(/CORS_ORIGINS/)]);

    for (const origin of [
      'https://console.example.net',
      'https://console.invalid',
      'https://localhost:5173',
      'https://157.245.243.9',
    ])
      expect(check({ ...valid, CORS_ORIGINS: origin }).warnings).toEqual([
        expect.stringMatching(/is a placeholder/),
      ]);
  });

  it('NODE_ENV del fichero no apaga las reglas de produccion, y se avisa de que no tiene efecto', () => {
    const report = check({
      ...valid,
      NODE_ENV: 'development',
      CORS_ORIGINS: 'http://localhost:5173',
    });

    expect(report.errors).toEqual([expect.stringMatching(/CORS_ORIGINS/)]);
    expect(report.warnings).toEqual([
      expect.stringMatching(/NODE_ENV has no effect/),
    ]);

    for (const name of SERVICE_FIXED_VARIABLES)
      expect(check({ ...valid, [name]: 'x' }).warnings).toEqual([
        `${name} has no effect here: the service sets it (systemd unit, ExecStart).`,
      ]);
  });

  it('un nombre mal escrito, que el backend ignoraria en silencio, se avisa', () => {
    const report = check({
      ...valid,
      CORS_ORIGIN: 'https://console.soporte-remoto.com.ar',
    });

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([
      expect.stringMatching(/^CORS_ORIGIN is not a variable of the backend/),
    ]);
  });

  it('las variables de los comandos de consola no van en el servidor', () => {
    const withPassword = check({
      ...valid,
      BOOTSTRAP_ADMIN_PASSWORD: 'Some-Admin-Password-1',
    });

    expect(withPassword.errors).toEqual([
      expect.stringMatching(/BOOTSTRAP_ADMIN_PASSWORD .*may hold a password/),
    ]);
    expect(printed(withPassword)).not.toContain('Some-Admin-Password-1');
    expect(check({ ...valid, RESET_ADMIN_EMAIL: '' }).warnings).toEqual([
      expect.stringMatching(/RESET_ADMIN_EMAIL belongs to the console/),
    ]);
  });

  it('TURN activado y mal configurado: no arrancaria', () => {
    expect(
      check({ ...valid, TURN_ENABLED: 'true', ICE_TURN_URLS: '' }).errors,
    ).toEqual([expect.stringMatching(/ICE_TURN_URLS es obligatorio/)]);
    expect(
      check({
        ...valid,
        TURN_ENABLED: 'true',
        ICE_TURN_URLS: 'turn:turn.soporte.com.ar:3478',
        TURN_AUTH_SECRET: USER_SECRET,
      }).errors,
    ).toEqual(['TURN_AUTH_SECRET debe ser distinto de JWT_SECRET_KEY']);
  });

  it('TURN activado y bien: el resumen da las URL, no el secreto', () => {
    const report = check({
      ...valid,
      ICE_STUN_URLS: 'stun:turn.soporte.com.ar:3478',
      TURN_ENABLED: 'true',
      ICE_TURN_URLS:
        'turn:turn.soporte.com.ar:3478?transport=udp,turns:turn.soporte.com.ar:5349?transport=tcp',
      TURN_AUTH_SECRET: TURN_SECRET,
    });

    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.summary.join('\n')).toContain(
      'enabled: turn:turn.soporte.com.ar:3478?transport=udp, turns:turn.soporte.com.ar:5349?transport=tcp',
    );
    expect(printed(report)).not.toContain(TURN_SECRET);
  });

  it('un secreto TURN que coturn (render-config.sh) no aceptaria: aviso', () => {
    expect(
      check({
        ...valid,
        TURN_ENABLED: 'true',
        ICE_TURN_URLS: 'turn:turn.soporte.com.ar:3478',
        TURN_AUTH_SECRET: `${TURN_SECRET}!*`,
      }).warnings,
    ).toEqual([expect.stringMatching(/render-config.sh refuses/)]);
  });

  it('TURN preparado pero apagado: se valida como si se activara', () => {
    const prepared = {
      ...valid,
      TURN_ENABLED: 'false',
      ICE_TURN_URLS: 'turn:turn.soporte.com.ar:3478',
      TURN_AUTH_SECRET: TURN_SECRET,
    };

    expect(check(prepared).warnings).toEqual([]);
    expect(check(prepared).summary.join('\n')).toMatch(
      /disabled; the TURN variables already written would be valid/,
    );
    expect(check({ ...prepared, TURN_AUTH_SECRET: 'corto' }).warnings).toEqual([
      expect.stringMatching(
        /with TURN_ENABLED=true the backend would not start: TURN_AUTH_SECRET/,
      ),
    ]);
  });
});

describe('las listas de variables', () => {
  const template = readFileSync(
    join(__dirname, '../../infra/backend/backend.env.example'),
    'utf8',
  );

  it('la plantilla del VPS tiene exactamente las variables del backend, sin errores de formato', () => {
    const file = parseEnvironmentFile(template);

    expect(file.errors).toEqual([]);
    expect(file.duplicates).toEqual([]);
    expect(Object.keys(file.values).sort()).toEqual(
      [
        ...REQUIRED_PRODUCTION_VARIABLES,
        ...OPTIONAL_PRODUCTION_VARIABLES,
      ].sort(),
    );
  });

  it('la plantilla vacia no arranca, y rellenando solo las obligatorias si, sin avisos', () => {
    const { values } = parseEnvironmentFile(template);

    expect(check(values).errors).toHaveLength(4);
    expect(check({ ...values, ...valid })).toEqual(
      expect.objectContaining({ errors: [], warnings: [] }),
    );
  });

  it('las de consola son las que leen bootstrap:admin y reset:admin-password', () => {
    expect([...CONSOLE_ONLY_VARIABLES].sort()).toEqual(
      [
        ...Object.values(BOOTSTRAP_ADMIN_ENV_KEYS),
        ...Object.values(RESET_ADMIN_PASSWORD_ENV_KEYS),
      ].sort(),
    );
  });

  /**
   * Las que el codigo del backend lee, buscadas en el propio codigo: una variable
   * nueva que no este en las listas (y por tanto tampoco en la plantilla ni en la
   * guia) hace fallar esta prueba.
   */
  it('cada variable que lee el backend esta en alguna lista', () => {
    const root = join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) =>
      readdirSync(dir).forEach((name) => {
        const path = join(dir, name);

        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && !/\.spec\.ts$/.test(name))
          files.push(path);
      });

    walk(root);

    const read = new Set<string>();
    const patterns = [
      /\.get(?:<[^>]*>)?\(\s*'([A-Z][A-Z0-9_]*)'/g,
      /\b[A-Z0-9_]+_ENV\s*=\s*'([A-Z][A-Z0-9_]*)'/g,
      /\b(?:process\.)?env\??\.([A-Z][A-Z0-9_]*)\b/g,
      /readOrigins\(\s*'([A-Z][A-Z0-9_]*)'/g,
    ];

    for (const file of files) {
      if (file.endsWith('production-environment.ts')) continue;

      const source = readFileSync(file, 'utf8');

      for (const pattern of patterns)
        for (const [, name] of source.matchAll(pattern)) read.add(name);
    }

    const listed = new Set([
      ...REQUIRED_PRODUCTION_VARIABLES,
      ...OPTIONAL_PRODUCTION_VARIABLES,
      ...PRODUCTION_DEFAULT_ONLY_VARIABLES,
      ...SERVICE_FIXED_VARIABLES,
      ...CONSOLE_ONLY_VARIABLES,
    ]);

    // Las de la conexion de los comandos de consola (`.env.production`).
    listed.add('DATABASE_URL');

    expect(read.size).toBeGreaterThan(15);
    expect([...read].filter((name) => !listed.has(name))).toEqual([]);
  });
});

describe('runProductionEnvironmentCheck', () => {
  const run = (content: string | null) => {
    const lines: string[] = [];
    const code = runProductionEnvironmentCheck(content, (line) =>
      lines.push(line),
    );

    return { code, output: lines.join('\n') };
  };

  it('correcto: 0, y dice que arrancaria', () => {
    const { code, output } = run(fileOf(valid));

    expect(code).toBe(EXIT_ENVIRONMENT_OK);
    expect(output).toMatch(/Result: the backend would start with this file\.$/);
  });

  it('con avisos sigue siendo 0, y los cuenta', () => {
    const { code, output } = run(
      fileOf({ ...valid, PORT: '3000' }) + 'A=1\nA=2\n',
    );

    expect(code).toBe(EXIT_ENVIRONMENT_OK);
    expect(output).toMatch(/with 3 warning\(s\) to review/);
    expect(output).toMatch(/WARNING: A is written more than once/);
  });

  it('con errores de formato o de valores: 1, y ningun secreto en la salida', () => {
    const { code, output } = run(
      fileOf({ ...valid, JWT_SECRET_KEY: 'corto' }) +
        `TURN_AUTH_SECRET="${TURN_SECRET}"\n`,
    );

    expect(code).toBe(EXIT_ENVIRONMENT_INVALID);
    expect(output).toMatch(/ERROR: Line 5 \(TURN_AUTH_SECRET\)/);
    expect(output).toMatch(/ERROR: JWT_SECRET_KEY/);
    for (const secret of [...SECRETS, 'corto'])
      expect(output).not.toContain(secret);
  });

  it('sin fichero en la entrada, o uno enorme: 2', () => {
    expect(run(null).code).toBe(EXIT_ENVIRONMENT_USAGE);
    expect(run('A=1\n'.repeat(20_000)).code).toBe(EXIT_ENVIRONMENT_USAGE);
  });
});
