import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { AddressInfo, connect, createServer, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource, DataSourceOptions } from 'typeorm';
import { buildTypeOrmOptions } from '../src/config/database.config';
import { runSchemaBootstrap } from '../src/database/schema-bootstrap/schema-bootstrap.cli';
import {
  applyPlan,
  createStatementGuard,
  inspectTarget,
  planSchema,
  SCHEMA_BOOTSTRAP_APPLICATION_NAME,
  SCHEMA_BOOTSTRAP_LOCK,
} from '../src/database/schema-bootstrap/schema-bootstrap.database';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';
import {
  EXIT_NOT_EMPTY,
  EXIT_OK,
  EXIT_REFUSED,
} from '../src/database/schema-bootstrap/schema-bootstrap.target';
import { ReadinessService } from '../src/health/readiness.service';

/**
 * `npm run db:bootstrap:production` contra PostgreSQL real.
 *
 * Cada caso crea su propia base, propiedad de un rol SIN superusuario (como el
 * dueno de la base en Neon), y las URL llevan una contrasena que nunca puede
 * aparecer en la salida. Solo corre contra un PostgreSQL local: nunca Neon.
 */
const ADMIN_URL = process.env.DATABASE_URL?.trim() ?? '';
const REPO_ROOT = join(__dirname, '..');
const OWNER = 'rc_schema_bootstrap_owner';
const PASSWORD = 'Db-Spec-Secret-9f3kQ';
const TABLES = [
  'users',
  'devices',
  'device_credentials',
  'device_enrollments',
  'support_requests',
  'remote_sessions',
  'device_application_inventories',
  'device_applications',
];

/** Lo que no son lecturas ni control de la transaccion. */
const ddlOf = (statements: readonly string[]) =>
  statements.filter(
    (sql) =>
      !/^\s*(SELECT|SHOW|START TRANSACTION|COMMIT|ROLLBACK|SET LOCAL)\b/i.test(
        sql,
      ),
  );

const tokenOf = (output: string): string => {
  const match = output.match(/--execute --confirm (\S+)/);

  if (!match) throw new Error(`--check did not print a token:\n${output}`);

  return match[1];
};

const waitFor = async (
  condition: () => Promise<boolean>,
  timeoutMs = 5000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return condition();
};

describe('inicializacion del esquema de produccion contra PostgreSQL', () => {
  let admin: Client;
  let dir: string;
  let host: string;
  let port: number;
  let development: string;
  const databases: string[] = [];
  const outputs: string[] = [];

  const adminUrlFor = (database: string): string => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${database}`;
    return url.toString();
  };

  const urlOf = (database: string, at = port): string =>
    `postgresql://${OWNER}:${PASSWORD}@${host}:${at}/${database}`;

  const createDatabase = async (label: string): Promise<string> => {
    const name = `rc_sb_${label}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    await admin.query(`CREATE DATABASE "${name}" OWNER ${OWNER}`);
    databases.push(name);

    return name;
  };

  /** Una conexion propia a esa base: como administrador, o como su dueno. */
  const onDatabase = async <T>(
    database: string,
    work: (client: Client) => Promise<T>,
    as: 'admin' | 'owner' = 'admin',
  ): Promise<T> => {
    const client = new Client({
      connectionString:
        as === 'admin' ? adminUrlFor(database) : urlOf(database),
    });

    await client.connect();

    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

  /** Todo el esquema `public` y las extensiones, para comparar antes y despues. */
  const snapshot = (database: string) =>
    onDatabase(database, async (client) => {
      const rows = async (sql: string) =>
        (await client.query<Record<string, unknown>>(sql)).rows;

      return {
        relations: await rows(
          `SELECT c.relname, c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' ORDER BY 1`,
        ),
        columns: await rows(
          `SELECT table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default
             FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 3`,
        ),
        indexes: await rows(
          `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
        ),
        constraints: await rows(
          `SELECT conrelid::regclass::text AS "table", conname, pg_get_constraintdef(oid) AS definition
             FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
        ),
        types: await rows(
          `SELECT typname, typtype::text FROM pg_type
            WHERE typnamespace = 'public'::regnamespace AND typtype IN ('e', 'd', 'r', 'm') ORDER BY 1`,
        ),
        functions: await rows(
          `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`,
        ),
        extensions: await rows(
          'SELECT extname, extversion FROM pg_extension ORDER BY 1',
        ),
      };
    });

  const rowCounts = (database: string) =>
    onDatabase(database, async (client) => {
      const counts: Record<string, number> = {};

      for (const table of TABLES)
        counts[table] = (
          await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM "${table}"`,
          )
        ).rows[0].n;

      return counts;
    });

  let runs = 0;

  /** El comando real, en el proceso, con ficheros de entorno propios. */
  const run = async (
    argv: string[],
    production: string,
    reference = urlOf(development),
  ) => {
    runs += 1;
    const envFile = join(dir, `production-${runs}.env`);
    const devEnvFile = join(dir, `development-${runs}.env`);

    writeFileSync(envFile, `DATABASE_URL=${production}\nNODE_ENV=production\n`);
    writeFileSync(
      devEnvFile,
      `DATABASE_URL=${reference}\nJWT_SECRET_KEY=dev\n`,
    );

    const lines: string[] = [];
    const statements: string[] = [];
    const code = await runSchemaBootstrap(
      [...argv, '--env-file', envFile, '--dev-env-file', devEnvFile],
      {
        repoRoot: dir,
        env: {},
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        onStatement: (sql) => statements.push(sql),
      },
    );
    const output = lines.join('\n');

    outputs.push(output);

    return { code, output, statements };
  };

  /** Lo que hace `synchronize` en desarrollo, sobre una base nueva, como su dueno. */
  const synchronizeWithTypeOrm = async (database: string) => {
    const dataSource = new DataSource({
      type: 'postgres',
      url: urlOf(database),
      entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
      synchronize: true,
    });

    await dataSource.initialize();
    await dataSource.destroy();
  };

  beforeAll(async () => {
    const target = new URL(ADMIN_URL);

    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
      throw new Error(
        `schema-bootstrap.db-spec solo corre contra un PostgreSQL local y DATABASE_URL apunta a ${target.hostname}`,
      );

    host = target.hostname;
    port = Number(target.port || 5432);
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER}') THEN
           CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}';
         END IF;
       END $$`,
    );
    dir = mkdtempSync(join(tmpdir(), 'rc-sb-db-'));
    development = await createDatabase('dev');
  });

  // Cierre de conexion: despues de CADA caso (bien, mal o a medias) no queda
  // ninguna conexion del comando abierta.
  afterEach(async () => {
    const closed = await waitFor(
      async () =>
        (
          await admin.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1',
            [SCHEMA_BOOTSTRAP_APPLICATION_NAME],
          )
        ).rows[0].n === 0,
    );

    expect(closed).toBe(true);
  });

  afterAll(async () => {
    for (const database of databases)
      await admin
        ?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => undefined);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER}`).catch(() => undefined);
    await admin?.end();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('modo --check: solo lee, no cambia nada, y da el plan y un token', async () => {
    const database = await createDatabase('check');
    const before = await snapshot(database);
    const { code, output, statements } = await run(
      ['--check'],
      urlOf(database),
    );

    expect(code).toBe(EXIT_OK);
    expect(output).toContain(
      'Ready: the database is empty and every check passed. Nothing was changed.',
    );
    // 26 desde la eliminacion administrativa: `IDX_users_email_live` sustituye
    // a la unicidad global del email. 30 desde el inventario de aplicaciones:
    // dos tablas y sus dos claves foraneas.
    expect(output).toContain('30 statements, in one transaction:');
    expect(output).toContain('1. CREATE EXTENSION IF NOT EXISTS "uuid-ossp";');
    expect(output).toContain(
      'vs development:    same server, another database',
    );
    expect(tokenOf(output)).toMatch(new RegExp(`^${database}-[0-9a-f]{12}$`));

    expect(statements.length).toBeGreaterThan(0);
    expect(ddlOf(statements)).toEqual([]);
    expect(await snapshot(database)).toEqual(before);
  });

  it('confirmacion ausente o incorrecta: no se aplica nada', async () => {
    const database = await createDatabase('confirm');
    const before = await snapshot(database);

    const missing = await run(['--execute'], urlOf(database));
    expect(missing.code).toBe(EXIT_REFUSED);
    expect(missing.output).toMatch(/--execute needs --confirm/);
    expect(missing.statements).toEqual([]);

    const wrong = await run(
      ['--execute', '--confirm', `${database}-000000000000`],
      urlOf(database),
    );
    expect(wrong.code).toBe(EXIT_REFUSED);
    expect(wrong.output).toMatch(
      /The confirmation does not match this database and this plan/,
    );
    expect(ddlOf(wrong.statements)).toEqual([]);

    expect(await snapshot(database)).toEqual(before);
  });

  it('base equivocada: el token de --check de otra base no sirve en esta', async () => {
    const checked = await createDatabase('checked');
    const other = await createDatabase('other');
    const before = await snapshot(other);
    const token = tokenOf((await run(['--check'], urlOf(checked))).output);

    const { code, output, statements } = await run(
      ['--execute', '--confirm', token],
      urlOf(other),
    );

    expect(code).toBe(EXIT_REFUSED);
    expect(output).toMatch(
      /printed for another database, or something changed/,
    );
    expect(ddlOf(statements)).toEqual([]);
    expect(await snapshot(other)).toEqual(before);
  });

  it('desarrollo igual a produccion por otro camino: lo detecta la identidad del servidor', async () => {
    const database = await createDatabase('alias');
    const before = await snapshot(database);

    // Otro puerto que lleva a la misma base, como un alias o el pooler.
    const sockets = new Set<Socket>();
    const alias = createServer((client) => {
      const upstream = connect(port, host);

      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
      }

      client.pipe(upstream).pipe(client);
    });

    await new Promise<void>((resolve) => alias.listen(0, host, resolve));

    try {
      const { code, output, statements } = await run(
        ['--check'],
        urlOf(database),
        urlOf(database, (alias.address() as AddressInfo).port),
      );

      expect(code).toBe(EXIT_REFUSED);
      expect(output).toContain('vs development:    THE SAME DATABASE');
      expect(output).toMatch(
        /reaches the same database as the development file/,
      );
      expect(ddlOf(statements)).toEqual([]);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => alias.close(resolve));
    }

    expect(await snapshot(database)).toEqual(before);
  });

  describe('inicializacion valida', () => {
    let database: string;
    let plan: string[];
    let execution: Awaited<ReturnType<typeof run>>;

    beforeAll(async () => {
      database = await createDatabase('create');

      const check = await run(['--check'], urlOf(database));
      plan = [...check.output.matchAll(/^ {2}\d+\. (.*);$/gm)].map(
        ([, sql]) => sql,
      );
      execution = await run(
        ['--execute', '--confirm', tokenOf(check.output)],
        urlOf(database),
      );
    });

    it('crea el esquema, exactamente con las sentencias revisadas, y lo verifica', () => {
      expect(execution.code).toBe(EXIT_OK);
      expect(execution.output).toContain('Committed.');
      expect(execution.output).toContain(
        'Result: the schema matches the entities and holds no data.',
      );
      expect(execution.output).toContain('Pending (TypeORM):   0 statement(s)');

      expect(plan).toHaveLength(30);
      expect(ddlOf(execution.statements).map((sql) => sql.trim())).toEqual(
        plan,
      );
    });

    it('en una transaccion, con el cerrojo, y sin borrar ni escribir datos', () => {
      const { statements } = execution;
      const start = statements.indexOf('START TRANSACTION');
      const lock = statements.findIndex((sql) =>
        sql.startsWith('SELECT pg_try_advisory_xact_lock'),
      );
      const firstDdl = statements.indexOf(ddlOf(statements)[0]);
      const commit = statements.lastIndexOf('COMMIT');

      expect(start).toBeGreaterThanOrEqual(0);
      expect(start).toBeLessThan(lock);
      expect(lock).toBeLessThan(firstDdl);
      expect(firstDdl).toBeLessThan(commit);

      const neutral = statements.map((sql) =>
        sql.replace(
          /ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL|NO ACTION)/g,
          '',
        ),
      );
      expect(
        neutral.filter((sql) =>
          /\b(DROP|TRUNCATE|DELETE|INSERT|UPDATE|ALTER TABLE \S+ (DROP|RENAME))\b/i.test(
            sql,
          ),
        ),
      ).toEqual([]);
    });

    it('creacion de indices: unicos, parciales con su condicion, y de historial', async () => {
      const indexes = await onDatabase(database, async (client) =>
        Object.fromEntries(
          (
            await client.query<{ indexname: string; indexdef: string }>(
              `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
            )
          ).rows.map(({ indexname, indexdef }) => [indexname, indexdef]),
        ),
      );

      expect(Object.keys(indexes)).toHaveLength(21); // 11 + 8 PK + 2 UNIQUE
      expect(indexes.PK_device_applications).toMatch(
        /^CREATE UNIQUE INDEX .*\("deviceId", "packageId"\)$/,
      );
      expect(indexes.IDX_device_credentials_active).toMatch(
        /^CREATE UNIQUE INDEX .* WHERE \("revokedAt" IS NULL\)$/,
      );
      expect(indexes.IDX_remote_sessions_device_active).toMatch(
        /^CREATE UNIQUE INDEX .*\("deviceId"\) WHERE .*'CONNECTING'.*'ACTIVE'/,
      );
      expect(indexes.IDX_remote_sessions_technician_active).toMatch(
        /^CREATE UNIQUE INDEX .*\("technicianId"\) WHERE .*'CONNECTING'.*'ACTIVE'/,
      );
      expect(indexes.IDX_support_requests_device_active).toMatch(
        /^CREATE UNIQUE INDEX .* WHERE .*'WAITING'.*'ASSIGNED'.*'ACCEPTED'/,
      );
      expect(indexes.IDX_remote_sessions_support_request).toMatch(
        /^CREATE UNIQUE INDEX .*\("supportRequestId"\)$/,
      );
      expect(indexes.IDX_remote_sessions_device_history).toMatch(
        /\("deviceId", "createdAt", id\)$/,
      );
    });

    it('creacion de foreign keys, con su ON DELETE, y restricciones que de verdad actuan', async () => {
      const foreignKeys = await onDatabase(database, async (client) =>
        (
          await client.query<{ fk: string }>(
            `SELECT conrelid::regclass::text || '.' || (SELECT attname FROM pg_attribute
                     WHERE attrelid = conrelid AND attnum = conkey[1])
                    || ' -> ' || confrelid::regclass::text || ' ' || confdeltype::text AS fk
               FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace
              ORDER BY 1`,
          )
        ).rows.map(({ fk }) => fk),
      );

      expect(foreignKeys).toEqual([
        'device_application_inventories.deviceId -> devices c',
        'device_applications.deviceId -> device_application_inventories c',
        'device_credentials.deviceId -> devices c',
        'device_enrollments.deviceId -> devices c',
        'remote_sessions.deviceId -> devices c',
        'remote_sessions.supportRequestId -> support_requests c',
        'remote_sessions.technicianId -> users r',
        'support_requests.deviceId -> devices c',
        'support_requests.technicianId -> users n',
      ]);

      // En una transaccion que se deshace: la base sigue vacia.
      await onDatabase(
        database,
        async (client) => {
          await client.query('BEGIN');

          try {
            const device = (
              await client.query<{ id: string }>(
                `INSERT INTO devices ("publicId") VALUES ('111-222-333') RETURNING id`,
              )
            ).rows[0].id;

            await client.query('SAVEPOINT s');
            await expect(
              client.query(
                `UPDATE devices SET "diagnosticsBatteryLevel" = 101`,
              ),
            ).rejects.toMatchObject({ code: '23514' });
            await client.query('ROLLBACK TO SAVEPOINT s');

            await client.query(
              `INSERT INTO support_requests ("deviceId") VALUES ($1)`,
              [device],
            );
            await expect(
              client.query(
                `INSERT INTO support_requests ("deviceId") VALUES ($1)`,
                [device],
              ),
            ).rejects.toMatchObject({ code: '23505' });
            await client.query('ROLLBACK TO SAVEPOINT s');

            await expect(
              client.query(
                `INSERT INTO device_credentials ("deviceId", "secretHash") VALUES ($1, 'x')`,
                [randomUUID()],
              ),
            ).rejects.toMatchObject({ code: '23503' });
          } finally {
            await client.query('ROLLBACK');
          }
        },
        'owner',
      );
    });

    it('sin seeds: ni usuarios, ni dispositivos, ni sesiones, ni datos de prueba', async () => {
      expect(await rowCounts(database)).toEqual(
        Object.fromEntries(TABLES.map((table) => [table, 0])),
      );
      expect(
        (await snapshot(database)).relations
          .filter(({ relkind }) => relkind === 'r')
          .map(({ relname }) => relname as string)
          .sort(),
      ).toEqual([...TABLES].sort());
    });

    it('--verify: el catalogo coincide con las entidades', async () => {
      const { code, output, statements } = await run(
        ['--verify'],
        urlOf(database),
      );

      expect(code).toBe(EXIT_OK);
      expect(output).toContain(
        'Foreign keys:        9, referenced table and ON DELETE checked',
      );
      expect(output).toContain(
        'Indexes:             12 (6 unique, 6 partial, conditions checked)',
      );
      expect(ddlOf(statements)).toEqual([]);
    });

    it('inicializacion repetida: detecta el esquema y no envia ninguna sentencia de cambio', async () => {
      const before = await snapshot(database);

      for (const argv of [
        ['--check'],
        ['--execute', '--confirm', `${database}-000000000000`],
      ]) {
        const { code, output, statements } = await run(argv, urlOf(database));

        expect(code).toBe(EXIT_NOT_EMPTY);
        expect(output).toContain(
          'The schema already exists: there is nothing to initialize',
        );
        expect(ddlOf(statements)).toEqual([]);
      }

      expect(await snapshot(database)).toEqual(before);
    });

    it('es el mismo esquema que crea synchronize de TypeORM', async () => {
      const synchronized = await createDatabase('sync');

      await synchronizeWithTypeOrm(synchronized);

      expect(await snapshot(database)).toEqual(await snapshot(synchronized));
    });

    it('compatibilidad de produccion: el backend arranca, esta listo y no toca el esquema', async () => {
      const before = await snapshot(database);
      const sent: string[] = [];
      const dataSource = new DataSource({
        ...buildTypeOrmOptions({
          DATABASE_URL: urlOf(database),
          NODE_ENV: 'production',
        }),
        entities: [join(__dirname, '../src/**/*.entity.ts')],
        logging: ['query', 'schema'],
        logger: {
          logQuery: (query: string) => void sent.push(query),
          logQueryError: () => undefined,
          logQuerySlow: () => undefined,
          logSchemaBuild: () => undefined,
          logMigration: () => undefined,
          log: () => undefined,
        },
      } as DataSourceOptions);

      await dataSource.initialize();

      try {
        expect(dataSource.options.synchronize).toBe(false);
        expect(await new ReadinessService(dataSource).isReady()).toBe(true);
        expect(
          (await dataSource.driver.createSchemaBuilder().log()).upQueries,
        ).toEqual([]);
      } finally {
        await dataSource.destroy();
      }

      expect(
        sent.filter((sql) => /^\s*(create|alter|drop)/i.test(sql)),
      ).toEqual([]);
      expect(await snapshot(database)).toEqual(before);
    });
  });

  it('base no vacia: una tabla ajena con datos queda intacta', async () => {
    const database = await createDatabase('foreign');

    await onDatabase(
      database,
      (client) =>
        client.query(
          `CREATE TABLE notes (id int PRIMARY KEY, body text);
           INSERT INTO notes VALUES (1, 'a'), (2, 'b'), (3, 'c');`,
        ),
      'owner',
    );

    const before = await snapshot(database);

    for (const argv of [
      ['--check'],
      ['--execute', '--confirm', `${database}-000000000000`],
    ]) {
      const { code, output, statements } = await run(argv, urlOf(database));

      expect(code).toBe(EXIT_NOT_EMPTY);
      expect(output).toContain('1 table (notes)');
      expect(output).toContain(
        'The database is not empty, so it is not initialized',
      );
      expect(ddlOf(statements)).toEqual([]);
    }

    expect(await snapshot(database)).toEqual(before);
    expect(
      await onDatabase(
        database,
        async (client) =>
          (
            await client.query<{ id: number; body: string }>(
              'SELECT id, body FROM notes ORDER BY id',
            )
          ).rows,
      ),
    ).toEqual([
      { id: 1, body: 'a' },
      { id: 2, body: 'b' },
      { id: 3, body: 'c' },
    ]);
  });

  it('tablas existentes con datos: el esquema ya creado no se toca', async () => {
    const database = await createDatabase('existing');

    await synchronizeWithTypeOrm(database);
    await onDatabase(
      database,
      (client) =>
        client.query(
          `INSERT INTO users (email, password, "fullName") VALUES ('a@example.com', 'hash', 'A')`,
        ),
      'owner',
    );

    const before = await snapshot(database);
    const { code, output, statements } = await run(
      ['--execute', '--confirm', `${database}-000000000000`],
      urlOf(database),
    );

    expect(code).toBe(EXIT_NOT_EMPTY);
    expect(output).toContain('The schema already exists');
    expect(ddlOf(statements)).toEqual([]);
    expect(await snapshot(database)).toEqual(before);
    expect((await rowCounts(database)).users).toBe(1);
  });

  it('un tipo o una funcion sueltos bastan para no darla por vacia', async () => {
    const withType = await createDatabase('type');
    const withFunction = await createDatabase('function');

    await onDatabase(
      withType,
      (client) => client.query(`CREATE TYPE mood AS ENUM ('ok')`),
      'owner',
    );
    await onDatabase(
      withFunction,
      (client) =>
        client.query(
          `CREATE FUNCTION one() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
        ),
      'owner',
    );

    const type = await run(['--check'], urlOf(withType));
    const fn = await run(['--check'], urlOf(withFunction));

    expect(type.code).toBe(EXIT_NOT_EMPTY);
    expect(type.output).toContain('Types:                  mood');
    expect(fn.code).toBe(EXIT_NOT_EMPTY);
    expect(fn.output).toContain('Functions:              one');
  });

  it('otra inicializacion en curso: el cerrojo detiene --check y --execute', async () => {
    const database = await createDatabase('locked');
    const before = await snapshot(database);

    // Del mismo rol y sin transaccion: solo cuenta el cerrojo que tiene.
    await onDatabase(
      database,
      async (other) => {
        await other.query('SELECT pg_advisory_lock($1, $2)', [
          ...SCHEMA_BOOTSTRAP_LOCK,
        ]);

        for (const argv of [
          ['--check'],
          ['--execute', '--confirm', `${database}-000000000000`],
        ]) {
          const { code, output, statements } = await run(argv, urlOf(database));

          expect(code).toBe(EXIT_REFUSED);
          expect(output).toContain(
            'Bootstrap lock:         HELD by another process',
          );
          expect(output).toContain(
            'BLOCKED: Another process holds the bootstrap lock',
          );
          expect(ddlOf(statements)).toEqual([]);
        }
      },
      'owner',
    );

    expect(await snapshot(database)).toEqual(before);
  });

  it('otras conexiones: una transaccion abierta o una de otro rol detienen; una inactiva no', async () => {
    const database = await createDatabase('sessions');
    const before = await snapshot(database);

    await onDatabase(
      database,
      async (sameRole) => {
        // Inactiva, como las que el pooler de Neon mantiene abiertas: no detiene.
        const idle = await run(['--check'], urlOf(database));

        expect(idle.code).toBe(EXIT_OK);
        expect(idle.output).toContain(
          'Other connections:      1 idle, 0 busy, 0 of other roles',
        );

        // Dentro de una transaccion: alguien esta trabajando en la base.
        await sameRole.query('BEGIN');
        await sameRole.query('SELECT 1');

        const busy = await run(['--check'], urlOf(database));

        expect(busy.code).toBe(EXIT_REFUSED);
        expect(busy.output).toContain(
          'BLOCKED: Other connections to this database are doing something: 1 running or inside a transaction, 0 of another role',
        );

        await sameRole.query('ROLLBACK');
      },
      'owner',
    );

    // De otro rol: PostgreSQL no deja ver que hace, asi que detiene.
    await onDatabase(database, async () => {
      const hidden = await run(['--check'], urlOf(database));

      expect(hidden.code).toBe(EXIT_REFUSED);
      expect(hidden.output).toContain(
        'Other connections:      0 idle, 0 busy, 1 of other roles',
      );
      expect(ddlOf(hidden.statements)).toEqual([]);
    });

    expect(await snapshot(database)).toEqual(before);
  });

  describe('dentro de la transaccion de creacion', () => {
    /** La aplicacion del plan tal cual la hace --execute, sin la CLI. */
    const prepare = async (database: string) => {
      const guard = createStatementGuard();
      const dataSource = new DataSource({
        type: 'postgres',
        url: urlOf(database),
        entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
        synchronize: false,
        installExtensions: false,
        applicationName: SCHEMA_BOOTSTRAP_APPLICATION_NAME,
        logger: guard.logger,
        extra: { max: 1 },
      });

      await dataSource.initialize();

      const { state } = await inspectTarget(dataSource, TABLES);
      const plan = await planSchema(dataSource, state!, TABLES);

      return { guard, dataSource, plan };
    };

    it('si otro proceso tomo el cerrojo despues de las comprobaciones, no crea nada', async () => {
      const database = await createDatabase('xactlock');
      const before = await snapshot(database);
      const { guard, dataSource, plan } = await prepare(database);

      try {
        await onDatabase(
          database,
          async (other) => {
            await other.query('SELECT pg_advisory_lock($1, $2)', [
              ...SCHEMA_BOOTSTRAP_LOCK,
            ]);

            await expect(
              applyPlan(dataSource, guard, plan, 'public', TABLES),
            ).rejects.toThrow(/Another process took the bootstrap lock first/);
          },
          'owner',
        );
      } finally {
        await dataSource.destroy();
      }

      expect(await snapshot(database)).toEqual(before);
    });

    it('si la base dejo de estar vacia despues de las comprobaciones, no crea nada', async () => {
      const database = await createDatabase('changed');
      const { guard, dataSource, plan } = await prepare(database);

      await onDatabase(
        database,
        (client) => client.query('CREATE TABLE late (id int)'),
        'owner',
      );

      const before = await snapshot(database);

      try {
        await expect(
          applyPlan(dataSource, guard, plan, 'public', TABLES),
        ).rejects.toMatchObject({
          exitCode: EXIT_NOT_EMPTY,
          message: expect.stringMatching(/stopped being empty/) as unknown,
        });
      } finally {
        await dataSource.destroy();
      }

      expect(await snapshot(database)).toEqual(before);
    });
  });

  it('dos inicializaciones a la vez: como mucho una crea el esquema, y nunca a medias', async () => {
    const database = await createDatabase('race');
    const before = await snapshot(database);
    const token = tokenOf((await run(['--check'], urlOf(database))).output);

    const results = await Promise.all([
      run(['--execute', '--confirm', token], urlOf(database)),
      run(['--execute', '--confirm', token], urlOf(database)),
    ]);
    const succeeded = results.filter(({ code }) => code === EXIT_OK).length;

    // Cada una ve a la otra trabajando (o su cerrojo, o su esquema) y se
    // detiene: pueden detenerse las dos, pero nunca crear dos veces.
    expect(succeeded).toBeLessThanOrEqual(1);
    for (const { code } of results)
      expect([EXIT_OK, EXIT_REFUSED, EXIT_NOT_EMPTY]).toContain(code);

    if (succeeded === 0) {
      expect(await snapshot(database)).toEqual(before);
      expect(
        (await run(['--execute', '--confirm', token], urlOf(database))).code,
      ).toBe(EXIT_OK);
    }

    expect((await run(['--verify'], urlOf(database))).code).toBe(EXIT_OK);
  });

  it('error durante la inicializacion: se deshace todo, no queda nada a medias', async () => {
    const database = await createDatabase('fault');

    // Un fallo REAL del servidor en mitad del plan: al crear remote_sessions,
    // la ultima tabla, cuando ya existen las otras cinco y la extension.
    await onDatabase(database, (client) =>
      client.query(`
        CREATE SCHEMA rc_fault;
        CREATE FUNCTION rc_fault.fail() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands()
                      WHERE object_identity = 'public.remote_sessions') THEN
            RAISE EXCEPTION 'fault injected while creating remote_sessions';
          END IF;
        END $$;
        CREATE EVENT TRIGGER rc_fault ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
          EXECUTE FUNCTION rc_fault.fail();
      `),
    );

    const before = await snapshot(database);
    const check = await run(['--check'], urlOf(database));

    expect(check.code).toBe(EXIT_OK);
    expect(check.output).toContain('Event triggers:         1');

    const { code, output, statements } = await run(
      ['--execute', '--confirm', tokenOf(check.output)],
      urlOf(database),
    );

    expect(code).toBe(EXIT_REFUSED);
    expect(output).toMatch(
      /Stopped: fault injected while creating remote_sessions/,
    );
    expect(output).not.toContain('Committed.');
    expect(output).toContain(
      'Not committed: PostgreSQL discards the whole transaction, so nothing was created.',
    );
    // Llego a enviar las siete primeras tablas (las del inventario de
    // aplicaciones van antes), la extension y la que fallo...
    expect(
      ddlOf(statements).filter((sql) => sql.startsWith('CREATE TABLE')),
    ).toHaveLength(8);
    // ...y no queda nada de ellas.
    expect(await snapshot(database)).toEqual(before);
  });

  it('TLS incorrecto contra el servidor real: no conecta', async () => {
    const database = await createDatabase('tls');
    const { code, output, statements } = await run(
      ['--check'],
      `${urlOf(database)}?sslmode=require`,
    );

    expect(code).toBe(EXIT_REFUSED);
    expect(output).toMatch(/Stopped: .*does not support SSL/);
    expect(statements).toEqual([]);
  });

  it('el comando de verdad (node + ts-node), con su codigo de salida y sin el entorno', async () => {
    const database = await createDatabase('spawn');
    const envFile = join(dir, 'spawn-production.env');
    const devEnvFile = join(dir, 'spawn-development.env');
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name !== 'DATABASE_URL' && !name.startsWith('PG'),
      ),
    );

    writeFileSync(envFile, `DATABASE_URL=${urlOf(database)}\n`);
    writeFileSync(devEnvFile, `DATABASE_URL=${urlOf(development)}\n`);

    const spawn = (env: NodeJS.ProcessEnv) =>
      spawnSync(
        process.execPath,
        [
          '-r',
          'tsconfig-paths/register',
          '-r',
          'reflect-metadata',
          '-r',
          'ts-node/register/transpile-only',
          'scripts/bootstrap-production-schema.ts',
          '--check',
          '--env-file',
          envFile,
          '--dev-env-file',
          devEnvFile,
        ],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 50_000 },
      );

    const ok = spawn(clean);
    outputs.push(ok.stdout + ok.stderr);

    expect(ok.status).toBe(EXIT_OK);
    expect(ok.stdout).toContain('Ready: the database is empty');

    // Una DATABASE_URL en el entorno (como la de `npm run test:db`) lo detiene.
    const ambient = spawn({ ...clean, DATABASE_URL: ADMIN_URL });
    outputs.push(ambient.stdout + ambient.stderr);

    expect(ambient.status).toBe(EXIT_REFUSED);
    expect(ambient.stderr).toMatch(
      /already has DATABASE_URL in its environment/,
    );
  });

  it('ninguna salida contiene la contrasena, el usuario, el host ni una URL', () => {
    const all = outputs.join('\n');

    expect(outputs.length).toBeGreaterThan(20);
    for (const secret of [PASSWORD, OWNER, `${host}:${port}`, 'postgresql://'])
      expect(all).not.toContain(secret);
    expect(all).not.toMatch(new RegExp(`\\b${host.replace(/\./g, '\\.')}\\b`));
  });
});
