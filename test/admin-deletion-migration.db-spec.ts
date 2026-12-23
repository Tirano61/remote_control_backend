import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource, DefaultNamingStrategy } from 'typeorm';
import { resolveDatabaseSsl } from '../src/config/database.config';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';

/**
 * `migrations/20261222_admin_deletion.{up,down}.sql` contra PostgreSQL real, en
 * un esquema temporal: los ficheros tal cual, enviados como los enviaria psql.
 *
 * - `down` sobre el esquema de las entidades deja el anterior: email unico en
 *   toda la tabla (con el nombre que TypeORM da a `@Column({ unique: true })`),
 *   sin `deletedAt` ni sus CHECK;
 * - `up` sobre ese esquema deja EXACTAMENTE el de las entidades: el catalogo
 *   coincide y TypeORM no tiene nada pendiente;
 * - las filas sobreviven a las dos; cada fichero es todo o nada.
 *
 * Que el esquema "anterior" es el de `main` antes de este cambio se comprobo
 * aparte, con las entidades compiladas de `main` (informe del Prompt).
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const migration = (direction: 'up' | 'down'): string =>
  readFileSync(
    join(
      __dirname,
      '..',
      'migrations',
      `20261222_admin_deletion.${direction}.sql`,
    ),
    'utf8',
  );

interface Catalog {
  columns: string[];
  constraints: string[];
  indexes: string[];
}

describe('migracion 20261222_admin_deletion (PostgreSQL real)', () => {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
  const schema = `rc_mig_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  let dataSource: DataSource;

  /** Un fichero de migracion entero, en una conexion propia con el esquema. */
  const apply = async (sql: string): Promise<Error | null> => {
    const client = new Client({
      connectionString: databaseUrl,
      ssl: resolveDatabaseSsl(databaseUrl),
    });
    await client.connect();

    try {
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(sql);
      return null;
    } catch (error) {
      return error as Error;
    } finally {
      await client.end();
    }
  };

  const catalog = async (): Promise<Catalog> => {
    const columns: Array<{ line: string }> = await dataSource.query(
      `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS line
         FROM information_schema.columns
        WHERE table_schema = $1
        ORDER BY table_name, column_name`,
      [schema],
    );
    const constraints: Array<{ line: string }> = await dataSource.query(
      `SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS line
         FROM pg_constraint
        WHERE connamespace = $1::regnamespace
        ORDER BY conname`,
      [schema],
    );
    const indexes: Array<{ line: string }> = await dataSource.query(
      `SELECT indexdef AS line FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname`,
      [schema],
    );

    return {
      columns: columns.map(({ line }) => line),
      constraints: constraints.map(({ line }) => line),
      indexes: indexes.map(({ line }) => line),
    };
  };

  const pending = async (): Promise<string[]> =>
    (await dataSource.driver.createSchemaBuilder().log()).upQueries.map(
      ({ query }) => query,
    );

  const rows = async () => ({
    users: await dataSource.query<unknown[]>(
      `SELECT email, "fullName", "isActive" FROM "${schema}"."users" ORDER BY email`,
    ),
    devices: await dataSource.query<unknown[]>(
      `SELECT "publicId", name FROM "${schema}"."devices" ORDER BY "publicId"`,
    ),
  });

  beforeAll(async () => {
    if (!databaseUrl || !LOCAL_HOSTS.has(new URL(databaseUrl).hostname))
      throw new Error(
        'La prueba de la migracion solo corre contra un PostgreSQL local (DATABASE_URL).',
      );

    dataSource = new DataSource({
      type: 'postgres',
      url: databaseUrl,
      ssl: resolveDatabaseSsl(databaseUrl),
      schema,
      entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
      synchronize: false,
    });
    await dataSource.initialize();
    await dataSource.query(`CREATE SCHEMA "${schema}"`);
    await dataSource.synchronize();

    await dataSource.query(
      `INSERT INTO "${schema}"."users" (email, password, "fullName", roles)
       VALUES ('admin@acme.com', 'hash', 'Admin', '{admin}'),
              ('ana@acme.com', 'hash', 'Ana', '{tecnico}')`,
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."devices" ("publicId", name) VALUES ('384-729-142', 'Tolva 01')`,
    );
  });

  afterAll(async () => {
    if (!dataSource?.isInitialized) return;

    await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await dataSource.destroy();
  });

  it('down deja el esquema anterior y up vuelve exactamente al de las entidades, con las filas intactas', async () => {
    const current = await catalog();
    const before = await rows();

    expect(await pending()).toEqual([]);

    // --- down
    expect(await apply(migration('down'))).toBeNull();

    const previous = await catalog();
    const legacyUnique = new DefaultNamingStrategy().uniqueConstraintName(
      'users',
      ['email'],
    );

    expect(legacyUnique).toBe('UQ_97672ac88f789774dd47f7c8be3');
    expect(
      previous.columns.filter((line) => line.includes('deletedAt')),
    ).toEqual([]);
    expect(previous.constraints).toContain(
      // `regclass` solo entrecomilla los nombres que lo necesitan.
      `${schema}.users ${legacyUnique} UNIQUE (email)`,
    );
    expect(
      previous.constraints.filter((line) => line.includes('deleted_inactive')),
    ).toEqual([]);
    expect(
      previous.indexes.filter((line) => line.includes('IDX_users_email_live')),
    ).toEqual([]);
    // Lo demas no cambia.
    expect(previous.columns).toEqual(
      current.columns.filter((line) => !line.includes('deletedAt')),
    );
    expect(await rows()).toEqual(before);

    // --- up
    expect(await apply(migration('up'))).toBeNull();

    expect(await catalog()).toEqual(current);
    expect(await pending()).toEqual([]);
    expect(await rows()).toEqual(before);
    expect(
      await dataSource.query(
        `SELECT count(*)::int AS deleted FROM "${schema}"."users" WHERE "deletedAt" IS NOT NULL`,
      ),
    ).toEqual([{ deleted: 0 }]);
  });

  it('up aplicada dos veces falla en la primera sentencia y no cambia nada', async () => {
    const current = await catalog();

    const error = await apply(migration('up'));

    expect(error?.message).toMatch(/"deletedAt".*already exists/);
    expect(await catalog()).toEqual(current);
    expect(await pending()).toEqual([]);
  });

  it('down se niega si ya hay algo eliminado, y no cambia nada', async () => {
    const current = await catalog();

    await dataSource.query(
      `UPDATE "${schema}"."users" SET "isActive" = false, "deletedAt" = now() WHERE email = 'ana@acme.com'`,
    );
    // Una cuenta nueva con el mismo email: la unicidad global no se podria restaurar.
    await dataSource.query(
      `INSERT INTO "${schema}"."users" (email, password, "fullName", roles)
       VALUES ('ana@acme.com', 'hash', 'Ana Nueva', '{tecnico}')`,
    );

    const error = await apply(migration('down'));

    expect(error?.message).toMatch(
      /^Not reverted: there are deleted users or devices/,
    );
    expect(await catalog()).toEqual(current);
    expect(
      await dataSource.query(
        `SELECT "fullName", "deletedAt" IS NOT NULL AS deleted FROM "${schema}"."users" WHERE email = 'ana@acme.com' ORDER BY "fullName"`,
      ),
    ).toEqual([
      { fullName: 'Ana', deleted: true },
      { fullName: 'Ana Nueva', deleted: false },
    ]);
  });
});
