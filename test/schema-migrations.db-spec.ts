import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';
import {
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_VERIFICATION_FAILED,
} from '../src/database/schema-bootstrap/schema-bootstrap.target';
import {
  loadMigrations,
  MIGRATION_APPLICATION_NAME,
  runSchemaMigrations,
  SCHEMA_MIGRATION_LOCK,
} from '../src/database/schema-migrations/schema-migrations.cli';
import { SchemaMigration } from '../src/database/schema-migrations/schema-migrations.registry';

/**
 * `npm run db:migrate:production` contra PostgreSQL real.
 *
 * Cada caso crea su propia base, propiedad de un rol SIN superusuario (como el
 * dueno de la base en Neon). "Antes" es el esquema de las entidades con los
 * `down` de las migraciones aplicados, de la ultima a la primera: el de
 * produccion antes de la eliminacion administrativa (lo comprueban
 * test/admin-deletion-migration.db-spec.ts y
 * test/device-application-inventory-migration.db-spec.ts). Las URL llevan una
 * contrasena que nunca puede aparecer en la salida. Solo corre contra un
 * PostgreSQL local: nunca Neon.
 */
const ADMIN_URL = process.env.DATABASE_URL?.trim() ?? '';
const REPO_ROOT = join(__dirname, '..');
const OWNER = 'rc_migrations_owner';
const OTHER = 'rc_migrations_other';
/** Un rol que no existe: el servidor lo nombra en su error. */
const GHOST = 'rc_migrations_ghost';
const PASSWORD = 'Db-Spec-Migr-9vKx';
const down = (name: string) =>
  readFileSync(join(REPO_ROOT, 'migrations', `${name}.down.sql`), 'utf8');
const ADMIN_DELETION_DOWN = down('20261222_admin_deletion');
const INVENTORY_DOWN = down('20261223_device_application_inventory');
const ALIAS_DOWN = down('20261228_device_alias');
const [ADMIN_DELETION, INVENTORY, ALIAS] = loadMigrations(REPO_ROOT);
const INVENTORY_TABLES = [
  'device_application_inventories',
  'device_applications',
];

/**
 * Que migraciones tiene aplicadas una base recien creada: ninguna (produccion
 * antes de la eliminacion administrativa), solo la primera, las dos primeras
 * (produccion antes del alias), o todas (el esquema de las entidades).
 */
type Stage = 'none' | 'admin-deletion' | 'inventory' | 'all';

/** Lo que no son lecturas ni control de la transaccion. */
const writesOf = (statements: readonly string[]) =>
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

describe('migraciones de produccion contra PostgreSQL', () => {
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

  const urlOf = (database: string, role = OWNER): string =>
    `postgresql://${role}:${PASSWORD}@${host}:${port}/${database}`;

  const onDatabase = async <T>(
    database: string,
    work: (client: Client) => Promise<T>,
    url = adminUrlFor(database),
  ): Promise<T> => {
    const client = new Client({ connectionString: url });

    await client.connect();

    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

  /**
   * Una base nueva de su dueno: el esquema de las entidades y, salvo con
   * `stage: 'all'`, vuelto al de antes de las migraciones que faltan, con filas
   * de uso real.
   */
  const createDatabase = async (
    label: string,
    { stage = 'none' }: { stage?: Stage } = {},
  ): Promise<string> => {
    const name = `rc_mg_${label}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    await admin.query(`CREATE DATABASE "${name}" OWNER ${OWNER}`);
    databases.push(name);

    const dataSource = new DataSource({
      type: 'postgres',
      url: urlOf(name),
      entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
      synchronize: true,
    });

    await dataSource.initialize();
    await dataSource.destroy();

    if (stage !== 'all')
      await onDatabase(
        name,
        async (client) => {
          await client.query(ALIAS_DOWN);
          if (stage !== 'inventory') await client.query(INVENTORY_DOWN);
          if (stage === 'none') await client.query(ADMIN_DELETION_DOWN);
          await client.query(`
            INSERT INTO "users" ("email", "password", "fullName", "roles")
            VALUES ('admin@example.net', 'x', 'Admin', '{admin}'),
                   ('tech@example.net', 'x', 'Tech', '{tecnico}');
            INSERT INTO "devices" ("publicId", "name", "isActive")
            VALUES ('111-111-111', 'Caja 1', true), ('222-222-222', 'Caja 2', false);
            INSERT INTO "support_requests" ("deviceId", "technicianId", "status")
            SELECT d.id, u.id, 'COMPLETED' FROM "devices" d, "users" u
             WHERE d."publicId" = '111-111-111' AND u.email = 'tech@example.net';
            INSERT INTO "remote_sessions" ("supportRequestId", "deviceId", "technicianId", "status", "endedBy")
            SELECT r.id, r."deviceId", r."technicianId", 'CLOSED', 'TECHNICIAN' FROM "support_requests" r;`);
        },
        urlOf(name),
      );

    return name;
  };

  /** Cada fila de cada tabla, sin `deletedAt` ni `alias` (lo que agregan las migraciones). */
  const dataOf = (database: string) =>
    onDatabase(database, async (client) => {
      const result: Record<string, string> = {};

      for (const table of [
        'users',
        'devices',
        'device_credentials',
        'device_enrollments',
        'support_requests',
        'remote_sessions',
      ])
        result[table] = (
          await client.query<{ data: string }>(
            `SELECT count(*) || ' ' || md5(coalesce(string_agg((to_jsonb(x) - 'deletedAt' - 'alias')::text, '|' ORDER BY x.id), '')) AS data FROM "${table}" x`,
          )
        ).rows[0].data;

      return result;
    });

  /** Los objetos que la migracion crea o quita, tal como estan. */
  const objectsOf = (database: string) =>
    onDatabase(database, async (client) => ({
      columns: (
        await client.query<{ c: string }>(
          `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name IN ('deletedAt', 'alias') ORDER BY 1`,
        )
      ).rows.map(({ c }) => c),
      constraints: (
        await client.query<{ c: string }>(
          `SELECT conname AS c FROM pg_constraint
            WHERE conrelid IN ('users'::regclass, 'devices'::regclass) AND contype IN ('u', 'c') ORDER BY 1`,
        )
      ).rows.map(({ c }) => c),
      liveEmailIndex:
        (
          await client.query(
            `SELECT 1 FROM pg_indexes WHERE indexname = 'IDX_users_email_live'`,
          )
        ).rowCount === 1,
      inventory: (
        await client.query<{ t: string }>(
          // Sin los NOT NULL, que PostgreSQL 18 tambien guarda en pg_constraint.
          `SELECT c.relname || ' ' || (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p', 'f', 'c', 'u')) AS t
             FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
              AND c.relname = ANY($1::text[])
            ORDER BY 1`,
          [INVENTORY_TABLES],
        )
      ).rows.map(({ t }) => t),
    }));

  const BEFORE = {
    columns: [],
    constraints: [
      'CHK_devices_diagnostics_battery_level',
      'UQ_6a1bf1137de567ba267cf34861e',
      'UQ_97672ac88f789774dd47f7c8be3',
    ],
    liveEmailIndex: false,
    inventory: [],
  };
  const AFTER = {
    columns: ['devices.alias', 'devices.deletedAt', 'users.deletedAt'],
    constraints: [
      'CHK_devices_deleted_inactive',
      'CHK_devices_diagnostics_battery_level',
      'CHK_users_deleted_inactive',
      'UQ_6a1bf1137de567ba267cf34861e',
    ],
    liveEmailIndex: true,
    // Tabla y cuantas restricciones tiene: PK + FK, y PK + CHECK + FK.
    inventory: ['device_application_inventories 2', 'device_applications 3'],
  };
  /** Produccion con la eliminacion administrativa ya aplicada. */
  const ADMIN_DELETION_ONLY = {
    ...AFTER,
    columns: ['devices.deletedAt', 'users.deletedAt'],
    inventory: [],
  };
  /** Produccion con las dos primeras aplicadas: la situacion antes del alias. */
  const WITHOUT_ALIAS = {
    ...AFTER,
    columns: ['devices.deletedAt', 'users.deletedAt'],
  };

  let runs = 0;

  const run = async (
    argv: string[],
    production: string,
    {
      reference = urlOf(development),
      repoRoot = REPO_ROOT,
      migrations,
    }: {
      reference?: string;
      repoRoot?: string;
      migrations?: readonly SchemaMigration[];
    } = {},
  ) => {
    runs += 1;
    const envFile = join(dir, `production-${runs}.env`);
    const devEnvFile = join(dir, `development-${runs}.env`);

    writeFileSync(envFile, `DATABASE_URL=${production}\n`);
    writeFileSync(devEnvFile, `DATABASE_URL=${reference}\n`);

    const lines: string[] = [];
    const statements: string[] = [];
    const code = await runSchemaMigrations(
      [...argv, '--env-file', envFile, '--dev-env-file', devEnvFile],
      {
        repoRoot,
        env: {},
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        onStatement: (sql) => statements.push(sql),
        migrations,
      },
    );
    const output = lines.join('\n');

    outputs.push(output);

    return { code, output, statements };
  };

  const check = async (database: string) => {
    const result = await run(['--check'], urlOf(database));

    expect(result.code).toBe(EXIT_OK);

    return tokenOf(result.output);
  };

  /** Una transaccion de otra sesion, abierta hasta `release()`. */
  const holdOpen = async (
    database: string,
    sql: string,
    parameters?: unknown[],
  ) => {
    const client = new Client({ connectionString: adminUrlFor(database) });

    await client.connect();
    await client.query('BEGIN');
    await client.query(sql, parameters);

    return {
      release: async () => {
        await client.query('COMMIT');
        await client.end();
      },
    };
  };

  beforeAll(async () => {
    const target = new URL(ADMIN_URL);

    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
      throw new Error(
        `schema-migrations.db-spec solo corre contra un PostgreSQL local y DATABASE_URL apunta a ${target.hostname}`,
      );

    host = target.hostname;
    port = Number(target.port || 5432);
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    for (const role of [OWNER, OTHER])
      await admin.query(
        `DO $$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
             CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}';
           END IF;
         END $$`,
      );
    dir = mkdtempSync(join(tmpdir(), 'rc-mg-db-'));
    development = `rc_mg_dev_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    await admin.query(`CREATE DATABASE "${development}" OWNER ${OWNER}`);
    databases.push(development);
  });

  // Despues de CADA caso (bien, mal o a medias) no queda ninguna conexion del
  // comando abierta, ni a produccion ni a desarrollo.
  afterEach(async () => {
    const closed = await waitFor(
      async () =>
        (
          await admin.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1',
            [MIGRATION_APPLICATION_NAME],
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
    for (const role of [OWNER, OTHER])
      await admin?.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    await admin?.end();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('--check: pendiente, el SQL del fichero y un token, sin cambiar nada', async () => {
    const database = await createDatabase('check');
    const data = await dataOf(database);
    const result = await run(['--check'], urlOf(database));

    expect(result.code).toBe(EXIT_OK);
    expect(result.output).toMatch(/20261222_admin_deletion\s+pending/);
    expect(result.output).toMatch(
      /20261223_device_application_inventory\s+pending/,
    );
    expect(result.output).toContain(ADMIN_DELETION.sha256);
    expect(result.output).toContain(INVENTORY.sha256);
    expect(result.output).toContain(
      'ALTER TABLE "users" DROP CONSTRAINT "UQ_97672ac88f789774dd47f7c8be3";',
    );
    expect(result.output).toContain('CREATE TABLE "device_applications" (');
    expect(result.output).toMatch(
      /3 migration\(s\) to apply, in this order, each in its own transaction/,
    );
    expect(result.output).toMatch(/users \(owned by this role\)/);
    expect(result.output).toMatch(
      /device_applications \(not created yet: a migration creates it\)/,
    );
    // Con --env-file, el comando impreso lo repite: --execute usa los mismos ficheros.
    expect(result.output).toMatch(
      /--execute --confirm \S+ --env-file ".+" --dev-env-file ".+"/,
    );
    expect(result.output).toMatch(
      /--execute --confirm \S+-migrate-[0-9a-f]{12}/,
    );
    expect(writesOf(result.statements)).toEqual([]);
    expect(await objectsOf(database)).toEqual(BEFORE);
    expect(await dataOf(database)).toEqual(data);
  });

  it('--verify antes: exit 4, la migracion pendiente y lo que le falta al esquema', async () => {
    const database = await createDatabase('verify-before');
    const result = await run(['--verify'], urlOf(database));

    expect(result.code).toBe(EXIT_VERIFICATION_FAILED);
    expect(result.output).toMatch(
      /Migrations:\s+20261222_admin_deletion pending, 20261223_device_application_inventory pending, 20261228_device_alias pending/,
    );
    // 6 de la eliminacion administrativa; 2 tablas y 2 claves foraneas; 1 columna.
    expect(result.output).toMatch(/Pending \(TypeORM\):\s+11 statement\(s\)/);
    expect(result.output).toMatch(/not every migration is applied/);
    // Las filas no son un problema del esquema.
    expect(result.output).not.toMatch(/PROBLEM: Table \w+ has \d+ row/);
    expect(writesOf(result.statements)).toEqual([]);
  });

  it('--execute con el token: aplica el cuerpo del fichero, verifica, y las filas siguen iguales', async () => {
    const database = await createDatabase('execute');
    const data = await dataOf(database);
    const token = await check(database);
    const result = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
    );

    expect(result.code).toBe(EXIT_OK);
    expect(result.output).toMatch(/Committed: 20261222_admin_deletion\./);
    expect(result.output).toMatch(
      /Committed: 20261223_device_application_inventory\./,
    );
    expect(result.output).toMatch(/Pending \(TypeORM\):\s+0 statement\(s\)/);
    expect(result.output).toMatch(
      /Result: every migration is applied and the schema is the one of this code/,
    );
    // Lo unico que no es una lectura: los cuerpos revisados, una vez cada uno,
    // tal cual y en orden.
    expect(writesOf(result.statements)).toEqual([
      ADMIN_DELETION.body,
      INVENTORY.body,
      ALIAS.body,
    ]);
    expect(result.statements).toContain(
      'SELECT pg_try_advisory_xact_lock($1, $2) AS "locked"',
    );
    expect(await objectsOf(database)).toEqual(AFTER);
    expect(await dataOf(database)).toEqual(data);

    // Despues: nada que aplicar, la verificacion pasa, y el token viejo ya no sirve.
    const again = await run(['--check'], urlOf(database));

    expect(again.code).toBe(EXIT_OK);
    expect(again.output).toMatch(/20261222_admin_deletion\s+applied/);
    expect(again.output).toMatch(
      /20261223_device_application_inventory\s+applied/,
    );
    expect(again.output).toMatch(/device_applications \(owned by this role\)/);
    expect(again.output).toMatch(/Nothing to apply/);
    expect(again.output).not.toMatch(/--execute --confirm/);

    const verify = await run(['--verify'], urlOf(database));

    expect(verify.code).toBe(EXIT_OK);
    expect(verify.output).toMatch(/Rows:\s+users 2, devices 2/);
    expect(verify.output).toMatch(
      /device_application_inventories 0, device_applications 0/,
    );

    const stale = await run(['--execute', '--confirm', token], urlOf(database));

    expect(stale.code).toBe(EXIT_REFUSED);
    expect(stale.output).toMatch(/there are none now/);
    expect(writesOf(stale.statements)).toEqual([]);
  });

  it('un token equivocado, o el de otra base, no aplica nada', async () => {
    const one = await createDatabase('token-a');
    const other = await createDatabase('token-b');
    const token = await check(one);

    for (const confirm of [token, `${token.slice(0, -1)}0`]) {
      const database = confirm === token ? other : one;
      const result = await run(
        ['--execute', '--confirm', confirm],
        urlOf(database),
      );

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(/The confirmation does not match/);
      expect(writesOf(result.statements)).toEqual([]);
      expect(await objectsOf(database)).toEqual(BEFORE);
    }
  });

  it('una transaccion con un lock sobre users: espera el lock_timeout del fichero, no cambia nada, y despues se aplica', async () => {
    const database = await createDatabase('lock');
    const token = await check(database);
    const holder = await holdOpen(
      database,
      `SELECT id FROM "users" WHERE email = 'tech@example.net' FOR UPDATE`,
    );
    const started = Date.now();
    const blocked = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
    );

    await holder.release();

    expect(blocked.code).toBe(EXIT_REFUSED);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
    expect(blocked.output).toMatch(/55P03/);
    expect(blocked.output).toMatch(
      /Not committed: 20261222_admin_deletion was rolled back/,
    );
    expect(await objectsOf(database)).toEqual(BEFORE);

    const retried = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
    );

    expect(retried.code).toBe(EXIT_OK);
    expect(await objectsOf(database)).toEqual(AFTER);
  });

  it('otra ejecucion a la vez (el cerrojo tomado): se detiene sin cambiar nada', async () => {
    const database = await createDatabase('concurrent');
    const token = await check(database);
    const holder = await holdOpen(
      database,
      'SELECT pg_advisory_xact_lock($1, $2)',
      [...SCHEMA_MIGRATION_LOCK],
    );

    try {
      const result = await run(
        ['--execute', '--confirm', token],
        urlOf(database),
      );

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(/Another run of this command is applying/);
      expect(writesOf(result.statements)).toEqual([]);
      expect(await objectsOf(database)).toEqual(BEFORE);
    } finally {
      await holder.release();
    }
  });

  it('a medias (una columna agregada a mano): ni --check ni --execute la tocan', async () => {
    const database = await createDatabase('partial');
    const token = await check(database);

    await onDatabase(database, (client) =>
      client.query('ALTER TABLE "users" ADD "deletedAt" TIMESTAMP'),
    );

    for (const argv of [['--check'], ['--execute', '--confirm', token]]) {
      const result = await run(argv, urlOf(database));

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(/PARTIAL: neither before nor after/);
      expect(result.output).toMatch(
        /column users\.deletedAt exists \(the migration creates it\)/,
      );
      expect(result.output).toMatch(/is neither applied nor pending/);
      expect(writesOf(result.statements)).toEqual([]);
    }

    expect((await objectsOf(database)).columns).toEqual(['users.deletedAt']);
  });

  it('con un rol que no es el dueno de las tablas: se detiene antes de aplicar', async () => {
    const database = await createDatabase('not-owner');

    await onDatabase(database, async (client) => {
      await client.query(`GRANT CONNECT ON DATABASE "${database}" TO ${OTHER}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${OTHER}`);
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${OTHER}`,
      );
    });

    const result = await run(['--check'], urlOf(database, OTHER));

    expect(result.code).toBe(EXIT_REFUSED);
    expect(result.output).toMatch(/users \(NOT owned by this role\)/);
    expect(result.output).toMatch(/does not own devices, users/);
    expect(await objectsOf(database)).toEqual(BEFORE);
  });

  it('una base creada ya con el esquema de las entidades: aplicada, nada que hacer, --verify en 0', async () => {
    const database = await createDatabase('fresh', { stage: 'all' });
    const checked = await run(['--check'], urlOf(database));

    expect(checked.code).toBe(EXIT_OK);
    expect(checked.output).toMatch(/20261222_admin_deletion\s+applied/);
    expect(checked.output).toMatch(
      /20261223_device_application_inventory\s+applied/,
    );
    expect(checked.output).toMatch(/Nothing to apply/);
    expect((await run(['--verify'], urlOf(database))).code).toBe(EXIT_OK);
  });

  it('20261228_device_alias sobre produccion actual (las dos anteriores aplicadas): aplica solo esa y las filas siguen iguales', async () => {
    const database = await createDatabase('alias', { stage: 'inventory' });
    const data = await dataOf(database);

    expect(await objectsOf(database)).toEqual(WITHOUT_ALIAS);

    const checked = await run(['--check'], urlOf(database));

    expect(checked.code).toBe(EXIT_OK);
    expect(checked.output).toMatch(/20261222_admin_deletion\s+applied/);
    expect(checked.output).toMatch(
      /20261223_device_application_inventory\s+applied/,
    );
    expect(checked.output).toMatch(/20261228_device_alias\s+pending/);
    expect(checked.output).toMatch(/1 migration\(s\) to apply/);
    expect(checked.output).toContain('ALTER TABLE "devices" ADD "alias" text;');
    expect(writesOf(checked.statements)).toEqual([]);
    expect(await objectsOf(database)).toEqual(WITHOUT_ALIAS);

    const result = await run(
      ['--execute', '--confirm', tokenOf(checked.output)],
      urlOf(database),
    );

    expect(result.code).toBe(EXIT_OK);
    expect(writesOf(result.statements)).toEqual([ALIAS.body]);
    expect(result.output).toMatch(/Committed: 20261228_device_alias\./);
    expect(result.output).toMatch(/Pending \(TypeORM\):\s+0 statement\(s\)/);
    expect(await objectsOf(database)).toEqual(AFTER);
    expect(await dataOf(database)).toEqual(data);
    expect(
      await onDatabase(
        database,
        async (client) =>
          (
            await client.query<{ alias: string | null }>(
              `SELECT DISTINCT "alias" FROM "devices"`,
            )
          ).rows,
      ),
    ).toEqual([{ alias: null }]);

    const again = await run(['--check'], urlOf(database));

    expect(again.output).toMatch(/Nothing to apply/);
    expect((await run(['--verify'], urlOf(database))).code).toBe(EXIT_OK);
  });

  describe('20261223_device_application_inventory, con la eliminacion administrativa ya aplicada', () => {
    it('--check muestra las que faltan; --execute aplica solo esas, en orden, y las filas siguen iguales', async () => {
      const database = await createDatabase('inventory', {
        stage: 'admin-deletion',
      });
      const data = await dataOf(database);

      expect(await objectsOf(database)).toEqual(ADMIN_DELETION_ONLY);

      const checked = await run(['--check'], urlOf(database));

      expect(checked.code).toBe(EXIT_OK);
      expect(checked.output).toMatch(/20261222_admin_deletion\s+applied/);
      expect(checked.output).toMatch(
        /20261223_device_application_inventory\s+pending/,
      );
      expect(checked.output).toMatch(
        /2 migration\(s\) to apply, in this order/,
      );
      expect(checked.output).not.toContain(ADMIN_DELETION.sha256);
      expect(checked.output).toContain(INVENTORY.sha256);
      expect(writesOf(checked.statements)).toEqual([]);

      const result = await run(
        ['--execute', '--confirm', tokenOf(checked.output)],
        urlOf(database),
      );

      expect(result.code).toBe(EXIT_OK);
      expect(writesOf(result.statements)).toEqual([INVENTORY.body, ALIAS.body]);
      expect(result.output).toMatch(
        /Committed: 20261223_device_application_inventory\./,
      );
      expect(result.output).toMatch(/Pending \(TypeORM\):\s+0 statement\(s\)/);
      expect(await objectsOf(database)).toEqual(AFTER);
      expect(await dataOf(database)).toEqual(data);
    });

    it('a medias (una de las tablas creada a mano): ni --check ni --execute la tocan', async () => {
      const database = await createDatabase('inventory-partial', {
        stage: 'admin-deletion',
      });
      const token = await check(database);

      await onDatabase(database, (client) =>
        client.query(
          'CREATE TABLE "device_application_inventories" ("deviceId" uuid)',
        ),
      );

      for (const argv of [['--check'], ['--execute', '--confirm', token]]) {
        const result = await run(argv, urlOf(database));

        expect(result.code).toBe(EXIT_REFUSED);
        expect(result.output).toMatch(
          /20261223_device_application_inventory\s+PARTIAL: neither before nor after/,
        );
        expect(result.output).toMatch(
          /table device_application_inventories exists \(the migration creates it\)/,
        );
        expect(result.output).toMatch(
          /column device_application_inventories\.deviceId exists \(the migration creates it\)/,
        );
        expect(result.output).toMatch(
          /table device_applications does not exist \(the migration creates it\)/,
        );
        expect(writesOf(result.statements)).toEqual([]);
      }

      expect((await objectsOf(database)).inventory).toEqual([
        'device_application_inventories 0',
      ]);
    });

    it('un rol duenyo de las tablas pero sin permiso para crear en el esquema: se detiene antes de aplicar', async () => {
      const database = await createDatabase('inventory-no-create', {
        stage: 'admin-deletion',
      });

      // Las tablas siguen siendo del rol; el esquema deja de serlo.
      await onDatabase(database, async (client) => {
        await client.query('ALTER SCHEMA public OWNER TO CURRENT_USER');
        await client.query(
          `REVOKE CREATE ON SCHEMA public FROM PUBLIC, ${OWNER}`,
        );
      });

      const result = await run(['--check'], urlOf(database));

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(
        /cannot create tables in schema public, and a pending migration creates device_application_inventories, device_applications/,
      );
      expect(result.output).not.toMatch(/--execute --confirm/);
      expect(await objectsOf(database)).toEqual(ADMIN_DELETION_ONLY);
    });
  });

  describe('un fichero que no deja lo que declara, o que falla a mitad', () => {
    let root: string;

    const fake = (
      name: string,
      body: string,
      declares: SchemaMigration['changes'],
    ) => {
      writeFileSync(
        join(root, 'migrations', `${name}.up.sql`),
        `BEGIN;\n${body}\nCOMMIT;\n`,
      );

      return { name, file: `migrations/${name}.up.sql`, changes: declares };
    };

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'rc-mg-root-'));
      mkdirSync(join(root, 'migrations'));
    });

    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('el catalogo no queda como declara: ROLLBACK, tambien de lo que si hizo', async () => {
      const database = await createDatabase('declares');
      const migration = fake(
        '29990101_declares',
        'ALTER TABLE "devices" ADD "note" text;',
        [
          { kind: 'column', table: 'devices', name: 'note', change: 'adds' },
          { kind: 'column', table: 'devices', name: 'other', change: 'adds' },
        ],
      );
      const options = { repoRoot: root, migrations: [migration] };
      const checked = await run(['--check'], urlOf(database), options);
      const result = await run(
        ['--execute', '--confirm', tokenOf(checked.output)],
        urlOf(database),
        options,
      );

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(
        /the catalog is not what the migration declares: column devices\.other does not exist/,
      );
      expect(result.output).toMatch(/was rolled back, so it changed nothing/);
      expect(
        await onDatabase(
          database,
          async (client) =>
            (
              await client.query(
                `SELECT 1 FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'note'`,
              )
            ).rowCount,
        ),
      ).toBe(0);
    });

    it('un error real del servidor a mitad del fichero: nada de lo anterior queda', async () => {
      const database = await createDatabase('server-error');
      const migration = fake(
        '29990102_fails',
        'ALTER TABLE "devices" ADD "note" text;\nALTER TABLE "users" DROP CONSTRAINT "does_not_exist";',
        [{ kind: 'column', table: 'devices', name: 'note', change: 'adds' }],
      );
      const options = { repoRoot: root, migrations: [migration] };
      const checked = await run(['--check'], urlOf(database), options);
      const result = await run(
        ['--execute', '--confirm', tokenOf(checked.output)],
        urlOf(database),
        options,
      );

      expect(result.code).toBe(EXIT_REFUSED);
      expect(result.output).toMatch(/42704/);
      expect(
        await onDatabase(
          database,
          async (client) =>
            (
              await client.query(
                `SELECT 1 FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'note'`,
              )
            ).rowCount,
        ),
      ).toBe(0);
    });
  });

  it('el proceso real (`npm run db:migrate:production`): --check, y con DATABASE_URL en el entorno no corre', async () => {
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

    const spawn = (env: NodeJS.ProcessEnv) => {
      const result = spawnSync(
        process.execPath,
        [
          '-r',
          'tsconfig-paths/register',
          '-r',
          'reflect-metadata',
          '-r',
          'ts-node/register/transpile-only',
          'scripts/migrate-production-schema.ts',
          '--check',
          '--env-file',
          envFile,
          '--dev-env-file',
          devEnvFile,
        ],
        { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 50_000 },
      );

      outputs.push(result.stdout + result.stderr);

      return result;
    };

    const checked = spawn(clean);

    expect(checked.status).toBe(EXIT_OK);
    expect(checked.stdout).toMatch(/20261222_admin_deletion\s+pending/);
    expect(checked.stdout).toMatch(
      /20261223_device_application_inventory\s+pending/,
    );

    const ambient = spawn({ ...clean, DATABASE_URL: ADMIN_URL });

    expect(ambient.status).toBe(EXIT_REFUSED);
    expect(ambient.stderr).toMatch(
      /already has DATABASE_URL in its environment/,
    );
    expect(await objectsOf(database)).toEqual(BEFORE);
  });

  it('un error del servidor que nombra al usuario sale con el usuario oculto', async () => {
    const database = await createDatabase('ghost');
    const result = await run(['--check'], urlOf(database, GHOST));

    expect(result.code).toBe(EXIT_REFUSED);
    // PostgreSQL: role "<usuario>" does not exist.
    expect(result.output).toMatch(/role "\[redacted\]" does not exist/);
  });

  it('ninguna salida contiene la contrasena, el usuario, el host ni una URL', () => {
    const all = outputs.join('\n');

    expect(outputs.length).toBeGreaterThan(20);
    for (const secret of [
      PASSWORD,
      OWNER,
      OTHER,
      GHOST,
      `${host}:${port}`,
      'postgresql://',
    ])
      expect(all).not.toContain(secret);
    expect(all).not.toMatch(new RegExp(`\\b${host.replace(/\./g, '\\.')}\\b`));
  });
});
