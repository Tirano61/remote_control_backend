import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { resolveDatabaseSsl } from '../src/config/database.config';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';
import { DeviceApplicationInventory } from '../src/devices/entities/device-application-inventory.entity';
import { DeviceApplication } from '../src/devices/entities/device-application.entity';
import { ReadinessService } from '../src/health/readiness.service';

/**
 * `migrations/20261223_device_application_inventory.{up,down}.sql` contra
 * PostgreSQL real, en un esquema temporal: los ficheros tal cual, enviados como
 * los enviaria psql.
 *
 * - `down` sobre el esquema de las entidades deja el anterior: sin las dos
 *   tablas, y todo lo demas (columnas, restricciones, indices, filas) igual;
 * - `up` sobre ese esquema deja EXACTAMENTE el de las entidades: el catalogo
 *   coincide y TypeORM no tiene nada pendiente;
 * - la version anterior (sin estas entidades) funciona sobre el esquema nuevo, y
 *   la nueva no esta lista sobre el anterior (la barrera del despliegue);
 * - los locks que toma `up` son los que dice su cabecera.
 *
 * Que el esquema "anterior" es el de `main` antes de este cambio se comprobo
 * aparte, con las entidades compiladas de `main` (informe del cambio).
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Las entidades de la version anterior a este cambio. */
const PREVIOUS_ENTITIES = SCHEMA_BOOTSTRAP_ENTITIES.filter(
  (entity) =>
    entity !== DeviceApplication && entity !== DeviceApplicationInventory,
);

/** Las tablas que ya existian: sus filas no pueden cambiar. */
const EXISTING_TABLES = [
  'users',
  'devices',
  'device_credentials',
  'device_enrollments',
  'support_requests',
  'remote_sessions',
];

const migration = (direction: 'up' | 'down'): string =>
  readFileSync(
    join(
      __dirname,
      '..',
      'migrations',
      `20261223_device_application_inventory.${direction}.sql`,
    ),
    'utf8',
  );

interface Catalog {
  columns: string[];
  constraints: string[];
  indexes: string[];
}

describe('migracion 20261223_device_application_inventory (PostgreSQL real)', () => {
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
  const schema = `rc_inv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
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

  /** Un fichero de migracion entero, en una conexion propia con el esquema. */
  const apply = async (sql: string): Promise<Error | null> => {
    const client = await connect();

    try {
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

  /** Sin lo que pertenece a las dos tablas nuevas. */
  const withoutInventory = ({ columns, constraints, indexes }: Catalog) => {
    const mine = (line: string) => /device_application/.test(line);

    return {
      columns: columns.filter((line) => !mine(line)),
      constraints: constraints.filter((line) => !mine(line)),
      indexes: indexes.filter((line) => !mine(line)),
    };
  };

  /** Lo que TypeORM cambiaria con estas entidades. */
  const pendingFor = async (
    entities: readonly (new () => object)[],
  ): Promise<string[]> => {
    const other = new DataSource({
      type: 'postgres',
      url: databaseUrl,
      ssl: resolveDatabaseSsl(databaseUrl),
      schema,
      entities: [...entities],
      synchronize: false,
    });
    await other.initialize();

    try {
      return (await other.driver.createSchemaBuilder().log()).upQueries.map(
        ({ query }) => query,
      );
    } finally {
      await other.destroy();
    }
  };

  /** La comprobacion de arranque de una version con estas entidades. */
  const readyWith = async (
    entities: readonly (new () => object)[],
  ): Promise<boolean> => {
    const other = new DataSource({
      type: 'postgres',
      url: databaseUrl,
      ssl: resolveDatabaseSsl(databaseUrl),
      schema,
      entities: [...entities],
      synchronize: false,
    });
    await other.initialize();

    try {
      return await new ReadinessService(other).isReady();
    } finally {
      await other.destroy();
    }
  };

  /** Cada fila de cada tabla que ya existia. */
  const existingRows = async () => {
    const result: Record<string, string> = {};

    for (const table of EXISTING_TABLES)
      result[table] = (
        await dataSource.query<Array<{ data: string }>>(
          `SELECT count(*) || ' ' || md5(coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id), '')) AS data FROM "${schema}"."${table}" x`,
        )
      )[0].data;

    return result;
  };

  const inventoryTables = async (): Promise<string[]> =>
    (
      await dataSource.query<Array<{ name: string }>>(
        `SELECT relname AS name FROM pg_class
          WHERE relnamespace = $1::regnamespace AND relkind = 'r' AND relname LIKE 'device_application%'
          ORDER BY 1`,
        [schema],
      )
    ).map(({ name }) => name);

  const seedInventory = async (publicId: string) => {
    await dataSource.query(
      `INSERT INTO "${schema}"."device_application_inventories" ("deviceId", "reportedAt")
       SELECT id, now() FROM "${schema}"."devices" WHERE "publicId" = $1`,
      [publicId],
    );
    await dataSource.query(
      `INSERT INTO "${schema}"."device_applications" ("deviceId", "packageId", installed, "versionName", "versionCode")
       SELECT id, 'com.dramirez.jaguar2', true, '3.4.1', '18' FROM "${schema}"."devices" WHERE "publicId" = $1`,
      [publicId],
    );
  };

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

    // Datos de uso real en las tablas que ya existian.
    await dataSource.query(`
      INSERT INTO "${schema}"."users" (email, password, "fullName", roles)
      VALUES ('admin@acme.com', 'hash', 'Admin', '{admin}'),
             ('ana@acme.com', 'hash', 'Ana', '{tecnico}');
      INSERT INTO "${schema}"."devices" ("publicId", name, "diagnosticsBatteryLevel", "lastConnectedAt")
      VALUES ('384-729-142', 'Tolva 01', 80, now()), ('645-589-107', 'T10A', NULL, NULL);
      INSERT INTO "${schema}"."device_credentials" ("deviceId", "secretHash")
      SELECT id, 'x' FROM "${schema}"."devices";
      INSERT INTO "${schema}"."support_requests" ("deviceId", "technicianId", status)
      SELECT d.id, u.id, 'COMPLETED' FROM "${schema}"."devices" d, "${schema}"."users" u
       WHERE d."publicId" = '384-729-142' AND u.email = 'ana@acme.com';
      INSERT INTO "${schema}"."remote_sessions" ("supportRequestId", "deviceId", "technicianId", status, "endedBy")
      SELECT r.id, r."deviceId", r."technicianId", 'CLOSED', 'TECHNICIAN' FROM "${schema}"."support_requests" r;`);
  });

  afterAll(async () => {
    if (!dataSource?.isInitialized) return;

    await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await dataSource.destroy();
  });

  it('down deja el esquema anterior y up vuelve exactamente al de las entidades, sin tocar ninguna fila existente', async () => {
    const current = await catalog();
    const rows = await existingRows();

    expect(await pendingFor(SCHEMA_BOOTSTRAP_ENTITIES)).toEqual([]);
    expect(await inventoryTables()).toEqual([
      'device_application_inventories',
      'device_applications',
    ]);

    // --- down: el esquema de la version anterior, con sus mismas filas.
    expect(await apply(migration('down'))).toBeNull();

    expect(await inventoryTables()).toEqual([]);
    expect(await catalog()).toEqual(withoutInventory(current));
    expect(await existingRows()).toEqual(rows);
    // Es exactamente el de las entidades anteriores.
    expect(await pendingFor(PREVIOUS_ENTITIES)).toEqual([]);

    // --- up
    expect(await apply(migration('up'))).toBeNull();

    expect(await catalog()).toEqual(current);
    expect(await pendingFor(SCHEMA_BOOTSTRAP_ENTITIES)).toEqual([]);
    expect(await existingRows()).toEqual(rows);
    expect(
      await dataSource.query(
        `SELECT (SELECT count(*) FROM "${schema}"."device_application_inventories")::int AS headers,
                (SELECT count(*) FROM "${schema}"."device_applications")::int AS applications`,
      ),
    ).toEqual([{ headers: 0, applications: 0 }]);
  });

  it('compatibilidad: la version anterior arranca lista sobre el esquema nuevo; la nueva NO sobre el anterior', async () => {
    // Esquema nuevo (migrado): la version anterior no ve nada que le falte ni
    // nada que cambiar (en produccion no sincroniza, pero tampoco tendria que).
    expect(await readyWith(PREVIOUS_ENTITIES)).toBe(true);
    expect(await pendingFor(PREVIOUS_ENTITIES)).toEqual([]);
    expect(await readyWith(SCHEMA_BOOTSTRAP_ENTITIES)).toBe(true);

    // Esquema anterior: la version nueva no esta lista (le faltan columnas), y
    // el despliegue vuelve a la anterior.
    expect(await apply(migration('down'))).toBeNull();
    expect(await readyWith(SCHEMA_BOOTSTRAP_ENTITIES)).toBe(false);
    expect(await readyWith(PREVIOUS_ENTITIES)).toBe(true);

    expect(await apply(migration('up'))).toBeNull();
  });

  it('up aplicada dos veces falla en la primera sentencia y no cambia nada', async () => {
    const current = await catalog();

    const error = await apply(migration('up'));

    expect(error?.message).toMatch(
      /relation "device_application_inventories" already exists/,
    );
    expect(await catalog()).toEqual(current);
    expect(await pendingFor(SCHEMA_BOOTSTRAP_ENTITIES)).toEqual([]);
  });

  it('down con inventarios recibidos: los borra a ellos y a nada mas', async () => {
    await seedInventory('384-729-142');
    const rows = await existingRows();
    const current = await catalog();

    expect(await apply(migration('down'))).toBeNull();
    expect(await existingRows()).toEqual(rows);
    expect(await inventoryTables()).toEqual([]);

    expect(await apply(migration('up'))).toBeNull();
    expect(await catalog()).toEqual(current);
    expect(await existingRows()).toEqual(rows);
  });

  it('borrar un dispositivo de verdad (fuera de la API) borra su inventario en cascada', async () => {
    await seedInventory('645-589-107');
    const client = await connect();

    try {
      await client.query('BEGIN');
      await client.query(
        `DELETE FROM "devices" WHERE "publicId" = '645-589-107'`,
      );
      const left = await client.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM "device_application_inventories") + (SELECT count(*) FROM "device_applications") AS n`,
      );
      expect(Number(left.rows[0].n)).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  describe('locks de up (los de su cabecera)', () => {
    beforeEach(async () => {
      expect(await apply(migration('down'))).toBeNull();
    });

    afterEach(async () => {
      if ((await inventoryTables()).length === 0)
        expect(await apply(migration('up'))).toBeNull();
    });

    it('con una transaccion que ESCRIBE en devices: espera como mucho 5 s, falla con 55P03 y no cambia nada', async () => {
      const before = await catalog();
      const writer = await connect();

      try {
        await writer.query('BEGIN');
        await writer.query(
          `UPDATE "devices" SET name = name WHERE "publicId" = '384-729-142'`,
        );

        const started = Date.now();
        const error = await apply(migration('up'));

        expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
        expect((error as Error & { code?: string })?.code).toBe('55P03');
        expect(await catalog()).toEqual(before);
      } finally {
        await writer.query('ROLLBACK');
        await writer.end();
      }
    });

    it('con una fila de devices bloqueada FOR NO KEY UPDATE (lo que hace el backend) y lecturas: se aplica', async () => {
      const locker = await connect();

      try {
        await locker.query('BEGIN');
        await locker.query(
          `SELECT id FROM "devices" WHERE "publicId" = '384-729-142' FOR NO KEY UPDATE`,
        );
        await locker.query(`SELECT count(*) FROM "devices"`);

        expect(await apply(migration('up'))).toBeNull();
      } finally {
        await locker.query('ROLLBACK');
        await locker.end();
      }

      expect(await inventoryTables()).toEqual([
        'device_application_inventories',
        'device_applications',
      ]);
    });
  });
});
