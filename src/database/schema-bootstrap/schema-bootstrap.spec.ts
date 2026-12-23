import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { Socket } from 'net';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { TLSSocket } from 'tls';
import {
  Entity,
  getMetadataArgsStorage,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { buildTypeOrmOptions } from '../../config/database.config';
import {
  parseArguments,
  runSchemaBootstrap,
  SchemaBootstrapOptions,
} from './schema-bootstrap.cli';
import {
  compareIdentities,
  confirmationToken,
  createStatementGuard,
  ServerIdentity,
  UUID_EXTENSION_STATEMENT,
  validatePlan,
} from './schema-bootstrap.database';
import {
  assertEntities,
  SCHEMA_BOOTSTRAP_ENTITIES,
} from './schema-bootstrap.entities';
import {
  assertNoAmbientConnection,
  assertTransport,
  connectionSecrets,
  createRedactor,
  describeTransport,
  EXIT_REFUSED,
  loadEnvFile,
  parseDatabaseTarget,
  readDatabaseUrl,
  SchemaBootstrapError,
  sameDatabaseOffline,
} from './schema-bootstrap.target';

/**
 * La inicializacion del esquema de produccion, sin base de datos: lo que se
 * comprueba ANTES de conectar, el plan, el guardia de sentencias y que nada la
 * ejecute por accidente. Contra PostgreSQL real: test/schema-bootstrap.db-spec.ts.
 */

const REPO_ROOT = join(__dirname, '../../..');

const NEON_USER = 'neondb_owner';
const NEON_PASSWORD = 'npg_Sup3rSecretValue';
const NEON_ENDPOINT = 'ep-quiet-river-a1b2c3d4';
const NEON_URL = `postgresql://${NEON_USER}:${NEON_PASSWORD}@${NEON_ENDPOINT}-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require`;
const NEON_DIRECT_URL = `postgresql://${NEON_USER}:${NEON_PASSWORD}@${NEON_ENDPOINT}.c-8.us-east-2.aws.neon.tech/neondb?sslmode=verify-full`;
const LOCAL_URL =
  'postgresql://app_owner:Local-Pass-123@127.0.0.1:5432/remote_control_dev';

const refused = (fn: () => unknown, message: RegExp) => {
  expect(fn).toThrow(SchemaBootstrapError);
  expect(fn).toThrow(message);
};

describe('inicializacion del esquema de produccion: antes de conectar', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rc-sb-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const envFile = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  describe('ficheros de entorno', () => {
    it('archivo ausente: se detiene y dice cual', () => {
      const missing = join(dir, '.env.production');

      refused(() => loadEnvFile(missing, 'production'), /does not exist/);
      refused(
        () => loadEnvFile(missing, 'production'),
        new RegExp(missing.replace(/[\\.]/g, (c) => `\\${c}`)),
      );
    });

    it('una carpeta no es un fichero de entorno', () => {
      refused(() => loadEnvFile(dir, 'production'), /is not a file/);
    });

    it('lee el fichero sin tocar process.env ni sobreescribir nada', () => {
      const before = { ...process.env };
      const file = loadEnvFile(
        envFile(
          '.env.production',
          `DATABASE_URL=${NEON_URL}\nPATH=evil\nRC_SB_ONLY_IN_FILE=1\n`,
        ),
        'production',
      );

      expect(file.values.DATABASE_URL).toBe(NEON_URL);
      expect(process.env).toEqual(before);
      expect(process.env.RC_SB_ONLY_IN_FILE).toBeUndefined();
    });

    it('variables faltantes: sin DATABASE_URL, o vacia, nombra las que si hay', () => {
      const without = loadEnvFile(
        envFile('a.env', 'JWT_SECRET_KEY=x\nCORS_ORIGINS=y\n'),
        'production',
      );
      const empty = loadEnvFile(
        envFile('b.env', 'DATABASE_URL=   \n'),
        'production',
      );

      refused(
        () => readDatabaseUrl(without, 'production'),
        /does not define DATABASE_URL \(it defines JWT_SECRET_KEY, CORS_ORIGINS\)/,
      );
      refused(
        () => readDatabaseUrl(empty, 'production'),
        /does not define DATABASE_URL/,
      );
    });

    it('una variable del proceso que cambiaria la conexion detiene todo, sin mostrar su valor', () => {
      const env = {
        PGHOST: 'other-host.example',
        DATABASE_URL: NEON_URL,
        PGUSER: '',
      };

      refused(() => assertNoAmbientConnection(env), /DATABASE_URL, PGHOST/);

      try {
        assertNoAmbientConnection(env);
      } catch (error) {
        expect((error as Error).message).not.toContain('other-host');
        expect((error as Error).message).not.toContain(NEON_PASSWORD);
      }

      expect(() => assertNoAmbientConnection({ PGUSER: ' ' })).not.toThrow();
    });
  });

  describe('la URL de produccion', () => {
    it('describe el destino sin usuario, contrasena ni host completo', () => {
      const target = parseDatabaseTarget(NEON_URL, 'production');

      expect(target).toMatchObject({
        database: 'neondb',
        port: 5432,
        pooled: true,
        loopback: false,
      });
      expect(target.label).toBe(
        'Neon c-8.us-east-2.aws.neon.tech, endpoint ep-...c3d4, pooled connection',
      );
      for (const secret of [NEON_USER, NEON_PASSWORD, NEON_ENDPOINT])
        expect(target.label + target.fingerprint).not.toContain(secret);
    });

    it('base equivocada: sin nombre de base, o una base del propio servidor', () => {
      refused(
        () =>
          parseDatabaseTarget(
            LOCAL_URL.replace('/remote_control_dev', '/'),
            'production',
          ),
        /does not name a database/,
      );
      for (const database of ['postgres', 'template0', 'template1'])
        refused(
          () =>
            parseDatabaseTarget(
              LOCAL_URL.replace('remote_control_dev', database),
              'production',
            ),
          /a database of the server itself/,
        );
      refused(
        () =>
          parseDatabaseTarget(
            LOCAL_URL.replace('postgresql:', 'mysql:'),
            'production',
          ),
        /not a PostgreSQL URL/,
      );
    });

    it('rechaza parametros que cambian servidor, esquema o certificado', () => {
      for (const parameter of [
        'host=10.0.0.9',
        'options=-c%20search_path%3Dother',
        'uselibpqcompat=true',
      ])
        refused(
          () =>
            parseDatabaseTarget(
              `${NEON_DIRECT_URL}&${parameter}`,
              'production',
            ),
          /parameters this command does not accept/,
        );
    });

    it('TLS incorrecto: fuera de esta maquina, sin cifrar o sin validar el certificado', () => {
      const plain = NEON_DIRECT_URL.replace('?sslmode=verify-full', '');

      refused(
        () => parseDatabaseTarget(plain, 'production'),
        /production TLS rule/,
      );
      refused(
        () => parseDatabaseTarget(`${plain}?sslmode=disable`, 'production'),
        /production TLS rule/,
      );
      refused(
        () => parseDatabaseTarget(`${plain}?sslmode=no-verify`, 'production'),
        /production TLS rule/,
      );

      expect(() => parseDatabaseTarget(NEON_URL, 'production')).not.toThrow();
      expect(() =>
        parseDatabaseTarget(NEON_DIRECT_URL, 'production'),
      ).not.toThrow();
      // En esta maquina, como el backend, no exige cifrado.
      expect(() => parseDatabaseTarget(LOCAL_URL, 'production')).not.toThrow();
    });

    it('el socket abierto: cifrado y con el certificado validado, salvo en esta maquina', () => {
      const remote = parseDatabaseTarget(NEON_URL, 'production');
      const local = parseDatabaseTarget(LOCAL_URL, 'production');
      const tls = (authorized: boolean): unknown =>
        Object.assign(Object.create(TLSSocket.prototype) as object, {
          authorized,
          getProtocol: () => 'TLSv1.3',
        });

      expect(describeTransport(new Socket())).toEqual({
        encrypted: false,
        authorized: false,
        protocol: null,
      });
      refused(
        () =>
          assertTransport(
            remote,
            describeTransport(new Socket()),
            'production',
          ),
        /is not encrypted/,
      );
      refused(
        () =>
          assertTransport(remote, describeTransport(tls(false)), 'production'),
        /certificate was not validated/,
      );
      expect(() =>
        assertTransport(remote, describeTransport(tls(true)), 'production'),
      ).not.toThrow();
      expect(() =>
        assertTransport(local, describeTransport(new Socket()), 'production'),
      ).not.toThrow();
    });
  });

  describe('desarrollo igual a produccion', () => {
    it('la misma URL, o el mismo endpoint por el pooler y directo, es la misma base', () => {
      const pooled = parseDatabaseTarget(NEON_URL, 'production');
      const direct = parseDatabaseTarget(NEON_DIRECT_URL, 'development');

      expect(
        sameDatabaseOffline(
          pooled,
          parseDatabaseTarget(NEON_URL, 'development'),
        ),
      ).toBe(true);
      expect(sameDatabaseOffline(pooled, direct)).toBe(true);
      expect(pooled.fingerprint).toBe(direct.fingerprint);
    });

    it('otro endpoint u otra base no lo es (sin conectar)', () => {
      const prod = parseDatabaseTarget(NEON_URL, 'production');
      const otherEndpoint = parseDatabaseTarget(
        NEON_URL.replace('a1b2c3d4', 'e5f6a7b8'),
        'development',
      );
      const otherDatabase = parseDatabaseTarget(
        NEON_URL.replace('/neondb?', '/remote_control?'),
        'development',
      );

      expect(sameDatabaseOffline(prod, otherEndpoint)).toBe(false);
      expect(sameDatabaseOffline(prod, otherDatabase)).toBe(false);
    });

    it('segun el servidor: identificador de sistema, OID de la base y rama de Neon', () => {
      const base: ServerIdentity = {
        database: 'neondb',
        databaseOid: '16390',
        schema: 'public',
        serverVersion: '18.7',
        inRecovery: false,
        canCreate: true,
        systemIdentifier: '7001',
        neonTimeline: null,
      };

      expect(compareIdentities(base, { ...base })).toBe('same-database');
      expect(
        compareIdentities(base, { ...base, systemIdentifier: '7002' }),
      ).toBe('different');
      expect(compareIdentities(base, { ...base, databaseOid: '16391' })).toBe(
        'same-server-other-database',
      );
      // Una rama de Neon comparte identificador de sistema, no la rama.
      expect(
        compareIdentities(
          { ...base, neonTimeline: 'a' },
          { ...base, neonTimeline: 'b' },
        ),
      ).toBe('different');
      expect(
        compareIdentities(
          { ...base, systemIdentifier: null, neonTimeline: 'a' },
          { ...base, systemIdentifier: null, neonTimeline: 'a' },
        ),
      ).toBe('same-database');
      // Sin nada que compare, la duda detiene el comando (lo decide la CLI).
      expect(
        compareIdentities(
          { ...base, systemIdentifier: null },
          { ...base, systemIdentifier: null },
        ),
      ).toBe('unknown');
    });
  });

  describe('ningun secreto en la salida', () => {
    it('oculta la URL, el usuario y la contrasena (tambien codificados), el host y el endpoint', () => {
      const encoded =
        'postgresql://user%40corp:p%40ss%2Fw0rd@db.internal.example:6543/app';
      const redact = createRedactor([
        ...connectionSecrets(NEON_URL),
        ...connectionSecrets(encoded),
      ]);
      const text = [
        `connect to ${NEON_URL} failed`,
        `password authentication failed for user "${NEON_USER}"`,
        `getaddrinfo ENOTFOUND ${NEON_ENDPOINT}-pooler.c-8.us-east-2.aws.neon.tech`,
        `endpoint ${NEON_ENDPOINT} is disabled`,
        `secret ${NEON_PASSWORD}`,
        'user user@corp with p@ss/w0rd at db.internal.example',
        'user%40corp p%40ss%2Fw0rd',
      ].join('\n');
      const shown = redact(text);

      for (const secret of [
        NEON_URL,
        NEON_USER,
        NEON_PASSWORD,
        NEON_ENDPOINT,
        'user@corp',
        'p@ss/w0rd',
        'user%40corp',
        'p%40ss%2Fw0rd',
        'db.internal.example',
      ])
        expect(shown).not.toContain(secret);

      expect(shown).toContain('password authentication failed for user');
    });

    it('una URL que no se puede leer tambien se oculta entera', () => {
      const broken = 'postgresql://u:pw-not-parseable@[bad/x';

      expect(createRedactor(connectionSecrets(broken))(`bad ${broken}`)).toBe(
        'bad [redacted]',
      );
    });
  });

  describe('el plan', () => {
    const TABLES = ['users', 'devices', 'device_credentials'];
    const PLAN = [
      { query: UUID_EXTENSION_STATEMENT },
      {
        query: `CREATE TABLE "users" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "roles" text array NOT NULL DEFAULT '{user}', "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_a" PRIMARY KEY ("id"))`,
      },
      {
        query: `CREATE TABLE "devices" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "diagnosticsBatteryLevel" smallint, CONSTRAINT "CHK_x" CHECK ("diagnosticsBatteryLevel" BETWEEN 0 AND 100), CONSTRAINT "PK_b" PRIMARY KEY ("id"))`,
      },
      {
        query: `CREATE TABLE "device_credentials" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "deviceId" uuid NOT NULL, "revokedAt" TIMESTAMP, CONSTRAINT "PK_c" PRIMARY KEY ("id"))`,
      },
      {
        query: `CREATE UNIQUE INDEX "IDX_device_credentials_active" ON "device_credentials" ("deviceId") WHERE "revokedAt" IS NULL`,
      },
      { query: `CREATE INDEX "IDX_status" ON "devices" ("id") ` },
      {
        query: `ALTER TABLE "device_credentials" ADD CONSTRAINT "FK_d" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
      },
    ];

    it('acepta un plan que solo crea las tablas de las entidades', () => {
      const plan = validatePlan(PLAN, TABLES);

      expect(plan.map(({ kind }) => kind)).toEqual([
        'extension',
        'table',
        'table',
        'table',
        'index',
        'index',
        'foreign-key',
      ]);
      expect(plan[4]).toMatchObject({ unique: true, partial: true });
      expect(plan[5]).toMatchObject({ unique: false, partial: false });
    });

    it.each([
      ['DROP TABLE "users"'],
      ['TRUNCATE "users"'],
      [`INSERT INTO "users" ("id") VALUES ('x')`],
      [`DELETE FROM "users"`],
      [`UPDATE "users" SET "roles" = '{admin}'`],
      [`ALTER TABLE "users" DROP COLUMN "roles"`],
      [`ALTER TABLE "users" RENAME TO "old_users"`],
      [`GRANT ALL ON "users" TO PUBLIC`],
      [`CREATE INDEX "IDX_x" ON "users" ("id"); DROP TABLE "devices"`],
      [`CREATE FUNCTION f() RETURNS int AS 'select 1' LANGUAGE sql`],
      [`DO 'begin perform 1; end'`],
    ])('rechaza una sentencia que no solo crea: %s', (query) => {
      refused(
        () => validatePlan([...PLAN, { query }], TABLES),
        /does more than create|does not apply/,
      );
    });

    it('rechaza parametros, tablas que faltan, sobran o se repiten, y cambios en otras tablas', () => {
      refused(
        () =>
          validatePlan(
            [...PLAN.slice(0, 6), { query: PLAN[6].query, parameters: [1] }],
            TABLES,
          ),
        /with parameters/,
      );
      refused(
        () => validatePlan(PLAN.slice(0, 2), TABLES),
        /missing: devices, device_credentials/,
      );
      refused(
        () =>
          validatePlan(
            [...PLAN, { query: `CREATE TABLE "audit" ("id" uuid NOT NULL)` }],
            TABLES,
          ),
        /unexpected or repeated: audit/,
      );
      refused(
        () => validatePlan([...PLAN, PLAN[1]], TABLES),
        /unexpected or repeated: users/,
      );
      refused(
        () =>
          validatePlan(
            [
              ...PLAN,
              { query: `CREATE INDEX "IDX_y" ON "remote_sessions" ("id") ` },
            ],
            TABLES,
          ),
        /changes tables it does not create/,
      );
    });

    it('el token de confirmacion ata ESTA base y ESTE plan', () => {
      const target = parseDatabaseTarget(NEON_URL, 'production');
      const identity: ServerIdentity = {
        database: 'neondb',
        databaseOid: '16390',
        schema: 'public',
        serverVersion: '18.7',
        inRecovery: false,
        canCreate: true,
        systemIdentifier: '7001',
        neonTimeline: null,
      };
      const plan = validatePlan(PLAN, TABLES);
      const token = confirmationToken(target, identity, plan);

      expect(token).toMatch(/^neondb-[0-9a-f]{12}$/);
      expect(confirmationToken(target, { ...identity }, [...plan])).toBe(token);
      expect(confirmationToken(target, identity, plan.slice(0, 6))).not.toBe(
        token,
      );
      expect(
        confirmationToken(target, { ...identity, databaseOid: '16391' }, plan),
      ).not.toBe(token);
      expect(
        confirmationToken(
          target,
          { ...identity, systemIdentifier: '7002' },
          plan,
        ),
      ).not.toBe(token);
      expect(
        confirmationToken(
          parseDatabaseTarget(LOCAL_URL, 'production'),
          identity,
          plan,
        ),
      ).not.toBe(token);
    });
  });

  describe('el guardia de sentencias', () => {
    it('deja pasar lecturas y el control de la transaccion, y nada mas', () => {
      const sent: string[] = [];
      const guard = createStatementGuard((sql) => sent.push(sql));

      guard.logger.logQuery('SELECT 1');
      guard.logger.logQuery('START TRANSACTION READ ONLY');
      guard.logger.logQuery(`SET LOCAL lock_timeout = '10s'`);
      guard.logger.logQuery('COMMIT');

      for (const sql of [
        'CREATE TABLE "x" ("id" int)',
        'DROP TABLE "users"',
        'SET search_path = other',
        UUID_EXTENSION_STATEMENT,
      ])
        expect(() => {
          guard.logger.logQuery(sql);
        }).toThrow(/not in the reviewed plan/);

      expect(sent).toEqual([
        'SELECT 1',
        'START TRANSACTION READ ONLY',
        `SET LOCAL lock_timeout = '10s'`,
        'COMMIT',
      ]);
    });

    it('las del plan, exactamente iguales y solo mientras estan autorizadas', () => {
      const guard = createStatementGuard();

      guard.authorize([UUID_EXTENSION_STATEMENT]);
      expect(() => {
        guard.logger.logQuery(UUID_EXTENSION_STATEMENT);
      }).not.toThrow();
      expect(() => {
        guard.logger.logQuery(`${UUID_EXTENSION_STATEMENT} `);
      }).toThrow();

      guard.revoke();
      expect(() => {
        guard.logger.logQuery(UUID_EXTENSION_STATEMENT);
      }).toThrow();
    });
  });

  describe('argumentos', () => {
    it('exige exactamente un modo', () => {
      refused(
        () => parseArguments([], REPO_ROOT),
        /exactly one of --check, --execute or --verify/,
      );
      refused(
        () => parseArguments(['--check', '--execute'], REPO_ROOT),
        /exactly one/,
      );
      refused(
        () => parseArguments(['--force'], REPO_ROOT),
        /Unknown argument: --force/,
      );
      refused(
        () => parseArguments(['--execute', '--confirm'], REPO_ROOT),
        /--confirm needs a value/,
      );
      refused(
        () => parseArguments(['--check', '--confirm', 'x'], REPO_ROOT),
        /only goes with --execute/,
      );
    });

    it('por defecto, los ficheros de la raiz del repositorio (no del cwd)', () => {
      expect(parseArguments(['--check'], REPO_ROOT)).toEqual({
        mode: 'check',
        confirm: null,
        envFile: join(REPO_ROOT, '.env.production'),
        devEnvFile: join(REPO_ROOT, '.env'),
      });
      expect(
        parseArguments(
          [
            '--execute',
            '--confirm',
            't',
            '--env-file',
            'p',
            '--dev-env-file',
            'd',
          ],
          REPO_ROOT,
        ),
      ).toEqual({
        mode: 'execute',
        confirm: 't',
        envFile: 'p',
        devEnvFile: 'd',
      });
    });
  });

  describe('el comando, sin llegar a conectar', () => {
    const run = async (argv: string[], env: Record<string, string> = {}) => {
      const lines: string[] = [];
      const statements: string[] = [];
      const options: SchemaBootstrapOptions = {
        repoRoot: dir,
        env,
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        onStatement: (sql) => statements.push(sql),
      };
      const code = await runSchemaBootstrap(argv, options);
      const output = lines.join('\n');

      for (const secret of [
        NEON_PASSWORD,
        NEON_USER,
        NEON_ENDPOINT,
        'Local-Pass-123',
        'app_owner',
      ])
        expect(output).not.toContain(secret);

      return { code, output, statements };
    };

    const files = (production: string, development = LOCAL_URL) => [
      '--env-file',
      envFile('.env.production', `DATABASE_URL=${production}\n`),
      '--dev-env-file',
      envFile('.env', `DATABASE_URL=${development}\n`),
    ];

    it('confirmacion ausente: ni siquiera lee los ficheros', async () => {
      const { code, output, statements } = await run([
        '--execute',
        '--env-file',
        join(dir, 'does-not-exist'),
      ]);

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toMatch(/--execute needs --confirm <token>/);
      expect(statements).toEqual([]);
    });

    it('archivo ausente', async () => {
      const { code, output } = await run(['--check']);

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toContain(
        `The production file does not exist: ${join(dir, '.env.production')}`,
      );
    });

    it('variables del proceso que podrian cambiar la conexion', async () => {
      const { code, output } = await run(['--check', ...files(NEON_URL)], {
        PGPASSWORD: 'x',
      });

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toMatch(/already has PGPASSWORD/);
    });

    it('desarrollo igual a produccion: se detiene antes de conectar', async () => {
      const { code, output, statements } = await run([
        '--check',
        ...files(NEON_URL, NEON_DIRECT_URL),
      ]);

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toMatch(/point to the same database/);
      expect(statements).toEqual([]);
    });

    it('TLS incorrecto: se detiene antes de conectar', async () => {
      const { code, output, statements } = await run([
        '--check',
        ...files(
          NEON_DIRECT_URL.replace('?sslmode=verify-full', '?sslmode=disable'),
        ),
      ]);

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toMatch(/production TLS rule/);
      expect(statements).toEqual([]);
    });

    it('conexion fallida: un mensaje sin credenciales ni host', async () => {
      const closed =
        'postgresql://app_owner:Local-Pass-123@127.0.0.1:1/remote_control';
      const { code, output, statements } = await run([
        '--check',
        ...files(
          closed,
          closed.replace('remote_control', 'remote_control_dev'),
        ),
      ]);

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toMatch(/Stopped: .*ECONNREFUSED/);
      expect(output).not.toContain('127.0.0.1');
      expect(statements).toEqual([]);
    });
  });
});

describe('las entidades de la inicializacion', () => {
  @Entity('rc_sb_spec_a')
  class SpecEntity {
    @PrimaryGeneratedColumn('uuid')
    id: string;
  }

  class NotAnEntity {}

  it('entidades ausentes, una clase sin @Entity o repetida: no hay plan', () => {
    expect(() => assertEntities([])).toThrow(/No TypeORM entity was given/);
    expect(() => assertEntities([NotAnEntity])).toThrow(
      /NotAnEntity is not a TypeORM entity/,
    );
    expect(() => assertEntities([SpecEntity, SpecEntity])).toThrow(
      /Repeated entity tables: rc_sb_spec_a/,
    );
    expect(assertEntities([SpecEntity])).toEqual(['rc_sb_spec_a']);
  });

  const sources = (pattern: RegExp): string[] => {
    const found: string[] = [];
    const walk = (folder: string) => {
      for (const name of readdirSync(folder)) {
        const path = join(folder, name);

        if (statSync(path).isDirectory()) walk(path);
        else if (pattern.test(name)) found.push(path);
      }
    };

    walk(join(REPO_ROOT, 'src'));
    return found;
  };

  it('son exactamente las clases con @Entity de src/', () => {
    // Cualquier fichero de src/ (salvo pruebas) que declare una entidad.
    const declared = sources(/^(?!.*\.spec\.ts$).*\.ts$/).flatMap((file) =>
      [
        ...readFileSync(file, 'utf8').matchAll(
          /@Entity\([^)]*\)[\s\S]*?export class (\w+)/g,
        ),
      ].map(([, name]) => name),
    );

    expect(declared.sort()).toEqual(
      SCHEMA_BOOTSTRAP_ENTITIES.map(({ name }) => name).sort(),
    );
    expect(
      assertEntities(SCHEMA_BOOTSTRAP_ENTITIES).every((table) =>
        getMetadataArgsStorage().tables.some(({ name }) => name === table),
      ),
    ).toBe(true);
  });

  it('son las que registran los modulos con TypeOrmModule.forFeature (autoLoadEntities)', () => {
    const registered = new Set(
      sources(/\.module\.ts$/).flatMap((file) =>
        [
          ...readFileSync(file, 'utf8').matchAll(
            /TypeOrmModule\.forFeature\(\[([^\]]*)\]\)/g,
          ),
        ].flatMap(([, list]) =>
          list
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean),
        ),
      ),
    );

    expect(registered).toEqual(
      new Set(SCHEMA_BOOTSTRAP_ENTITIES.map(({ name }) => name)),
    );
  });
});

describe('ningun arranque inicializa ni sincroniza el esquema', () => {
  /** Los ficheros de src/, fuera de esta carpeta, que mencionan `pattern`. */
  const filesMentioning = (pattern: RegExp): string[] => {
    const found: string[] = [];
    const walk = (folder: string) => {
      for (const name of readdirSync(folder)) {
        const path = join(folder, name);

        if (statSync(path).isDirectory()) {
          if (name !== 'schema-bootstrap') walk(path);
        } else if (
          name.endsWith('.ts') &&
          pattern.test(readFileSync(path, 'utf8'))
        )
          found.push(relative(REPO_ROOT, path).replace(/\\/g, '/'));
      }
    };

    walk(join(REPO_ROOT, 'src'));

    return found.sort();
  };

  /**
   * Comandos de consola que reutilizan las comprobaciones de la base de destino
   * (fichero explicito, identidad, TLS). No los importa la aplicacion: lo
   * comprueba la prueba siguiente.
   */
  const CONSOLE_COMMANDS = [
    'src/auth/bootstrap-admin-production.ts',
    'src/database/schema-migrations/schema-migrations.cli.ts',
  ];

  it('nada en src/ importa la inicializacion, salvo ella misma y los comandos de consola', () => {
    expect(filesMentioning(/schema-bootstrap/)).toEqual(
      [
        ...CONSOLE_COMMANDS,
        ...CONSOLE_COMMANDS.map((file) => file.replace(/\.ts$/, '.spec.ts')),
      ].sort(),
    );
  });

  it('y nada en src/ importa esos comandos de consola, salvo sus pruebas', () => {
    for (const command of CONSOLE_COMMANDS) {
      const module = command.replace(/^.*\//, '').replace(/\.ts$/, '');

      expect(
        filesMentioning(new RegExp(`['/]${module}['"]`)).filter(
          (file) => !file.endsWith('.spec.ts'),
        ),
      ).toEqual([]);
    }
  });

  it('solo `db:bootstrap:production` la ejecuta; ningun start, ni el despliegue', () => {
    const { scripts } = JSON.parse(
      readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };

    expect(
      Object.entries(scripts)
        .filter(([, command]) =>
          command.includes('bootstrap-production-schema'),
        )
        .map(([name]) => name),
    ).toEqual(['db:bootstrap:production']);

    const deployment = [
      '.github/workflows/deploy.yml',
      'infra/backend/bin/rc-backend-deploy',
      'infra/backend/ci/build-artifact.sh',
      'infra/backend/ci/deploy-over-ssh.sh',
      'infra/backend/ci/smoke-test.sh',
      'infra/backend/systemd/remote-control-backend.service',
      'infra/backend/setup-vps.sh',
    ].map((file) => readFileSync(join(REPO_ROOT, file), 'utf8'));

    for (const content of deployment) {
      expect(content).not.toMatch(
        /db:bootstrap|bootstrap-production-schema|schema:diff/,
      );
      expect(content).not.toMatch(/DATABASE_SYNCHRONIZE\s*=\s*true/);
    }

    // El servicio fija NODE_ENV=production en la propia linea de arranque.
    expect(deployment[5]).toMatch(/ExecStart=.*NODE_ENV=production/);
  });

  it('con NODE_ENV=production el backend nunca sincroniza ni instala extensiones', () => {
    const options = buildTypeOrmOptions({
      DATABASE_URL: NEON_URL,
      NODE_ENV: 'production',
    }) as {
      synchronize?: boolean;
      installExtensions?: boolean;
      dropSchema?: boolean;
      migrationsRun?: boolean;
    };

    expect(options).toMatchObject({
      synchronize: false,
      installExtensions: false,
    });
    expect(options.dropSchema).toBeFalsy();
    expect(options.migrationsRun).toBeFalsy();
    expect(() =>
      buildTypeOrmOptions({
        DATABASE_URL: NEON_URL,
        NODE_ENV: 'production',
        DATABASE_SYNCHRONIZE: 'true',
      }),
    ).toThrow(/no se admite con NODE_ENV=production/);
  });
});
