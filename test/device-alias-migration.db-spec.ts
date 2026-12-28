import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { resolveDatabaseSsl } from '../src/config/database.config';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';
import { ReadinessService } from '../src/health/readiness.service';

/**
 * `migrations/20261228_device_alias.{up,down}.sql` contra PostgreSQL real, en un
 * esquema temporal con datos: los ficheros tal cual, como los enviaria psql.
 *
 * La version anterior de verdad (compilada desde `main`) sobre el esquema nuevo se
 * comprobo aparte, en un laboratorio: ver migrations/README.md.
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
      `20261228_device_alias.${direction}.sql`,
    ),
    'utf8',
  );

describe('migracion 20261228_device_alias (PostgreSQL real)', () => {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
  const schema = `rc_alias_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  let dataSource: DataSource;

  const connect = async (): Promise<Client> => {
    const client = new Client({
      connectionString: databaseUrl,
      ssl: resolveDatabaseSsl(databaseUrl),
    });
    await client.connect();
    await client.query(`SET search_path TO "${schema}"`);
    return client;
  };

  const apply = async (
    direction: 'up' | 'down',
  ): Promise<(Error & { code?: string }) | null> => {
    const client = await connect();

    try {
      await client.query(migration(direction));
      return null;
    } catch (error) {
      return error as Error;
    } finally {
      await client.end();
    }
  };

  /** Lo que TypeORM cambiaria todavia. */
  const pending = async (): Promise<string[]> =>
    (await dataSource.driver.createSchemaBuilder().log()).upQueries.map(
      ({ query }) => query,
    );

  const ready = () => new ReadinessService(dataSource).isReady();

  /** Cada dispositivo entero, sin la columna nueva. */
  const devices = () =>
    dataSource.query<Array<{ row: Record<string, unknown> }>>(
      `SELECT to_jsonb(d) - 'alias' AS row FROM "${schema}"."devices" d ORDER BY "publicId"`,
    );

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
    await dataSource.query(`
      INSERT INTO "${schema}"."devices" ("publicId", name, "diagnosticsBatteryLevel", "isActive", "deletedAt")
      VALUES ('111-111-111', 'Akron - Planta Norte - Balanza 1', 80, true, NULL),
             ('222-222-222', NULL, NULL, true, NULL),
             ('333-333-333', 'Eliminado', NULL, false, now())`);
  });

  afterAll(async () => {
    if (!dataSource?.isInitialized) return;

    await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await dataSource.destroy();
  });

  it('down y up: el esquema de las entidades, las filas intactas y todos sin alias; la version nueva solo esta lista con la columna', async () => {
    const before = await devices();
    expect(await pending()).toEqual([]);

    expect(await apply('down')).toBeNull();
    expect(await pending()).toEqual([
      `ALTER TABLE "${schema}"."devices" ADD "alias" text`,
    ]);
    expect(await ready()).toBe(false);
    expect(await devices()).toEqual(before);

    expect(await apply('up')).toBeNull();
    expect(await pending()).toEqual([]);
    expect(await ready()).toBe(true);
    expect(await devices()).toEqual(before);
    expect(
      await dataSource.query(
        `SELECT count(*)::int AS n FROM "${schema}"."devices" WHERE alias IS NULL`,
      ),
    ).toEqual([{ n: 3 }]);
  });

  it('aplicada dos veces: 42701 y nada cambia, tampoco los alias', async () => {
    await dataSource.query(
      `UPDATE "${schema}"."devices" SET alias = 'Norte' WHERE "publicId" = '111-111-111'`,
    );

    expect((await apply('up'))?.code).toBe('42701');
    expect(
      await dataSource.query(
        `SELECT "publicId" FROM "${schema}"."devices" WHERE alias = 'Norte'`,
      ),
    ).toEqual([{ publicId: '111-111-111' }]);
  });

  it('con una transaccion que usa devices: espera como mucho 5 s, 55P03 y nada cambia; al soltarla se aplica', async () => {
    expect(await apply('down')).toBeNull();
    const holder = await connect();

    try {
      await holder.query('BEGIN');
      await holder.query('SELECT count(*) FROM "devices"');

      const started = Date.now();
      expect((await apply('up'))?.code).toBe('55P03');
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
      expect(await pending()).toHaveLength(1);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }

    expect(await apply('up')).toBeNull();
    expect(await pending()).toEqual([]);
  });
});
