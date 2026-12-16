import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { DataSource, DataSourceOptions } from 'typeorm';
import { buildTypeOrmOptions } from '../src/config/database.config';
import { ReadinessService } from '../src/health/readiness.service';

/**
 * Lo que pasa con el esquema al arrancar en produccion, contra un PostgreSQL real:
 * no se toca, y una release a la que le falta una migracion no se da por lista.
 */
const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';
const schema = `rc_health_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

describe('arranque en produccion y esquema', () => {
  const opened: DataSource[] = [];
  const statements: string[] = [];
  let admin: DataSource;

  /** Las opciones reales de la aplicacion, sobre un esquema propio. */
  const open = async (nodeEnv: string): Promise<DataSource> => {
    const dataSource = new DataSource({
      ...buildTypeOrmOptions({ DATABASE_URL, NODE_ENV: nodeEnv }),
      entities: [join(__dirname, '../src/**/*.entity.ts')],
      schema,
      logging: ['query', 'schema'],
      logger: {
        logQuery: (query: string) => void statements.push(query),
        logQueryError: () => undefined,
        logQuerySlow: () => undefined,
        logSchemaBuild: () => undefined,
        logMigration: () => undefined,
        log: () => undefined,
      },
    } as DataSourceOptions);

    opened.push(dataSource);

    return dataSource.initialize();
  };

  /** Un proceso recien arrancado. */
  const isReady = async () =>
    new ReadinessService(await open('production')).isReady();

  beforeAll(async () => {
    const { hostname } = new URL(DATABASE_URL);

    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname))
      throw new Error(
        `health.db-spec solo corre contra un PostgreSQL local y DATABASE_URL apunta a ${hostname}`,
      );

    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    admin = await new DataSource({
      type: 'postgres',
      url: DATABASE_URL,
    }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
  });

  afterAll(async () => {
    for (const dataSource of opened) await dataSource.destroy();
    await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.destroy();
  });

  it('con la base vacia no crea nada y no esta lista', async () => {
    expect(await isReady()).toBe(false);

    expect(
      statements.filter((s) => /^\s*(create|alter|drop)/i.test(s)),
    ).toEqual([]);
    expect(
      await admin.query(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
        [schema],
      ),
    ).toEqual([]);
  });

  it('esta lista con el esquema de esta version', async () => {
    await open('development');

    expect(await isReady()).toBe(true);
  });

  it('una columna de mas no importa: asi se puede volver a la release anterior', async () => {
    await admin.query(`ALTER TABLE "${schema}"."devices" ADD "fromNext" text`);

    expect(await isReady()).toBe(true);

    // Y `synchronize` no la ha borrado, que es lo que haria en desarrollo.
    const columns: unknown[] = await admin.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'devices' AND column_name = 'fromNext'`,
      [schema],
    );
    expect(columns).toHaveLength(1);
  });

  it('una columna de menos si: la migracion va antes que la release', async () => {
    await admin.query(
      `ALTER TABLE "${schema}"."devices" DROP COLUMN "lastConnectedAt"`,
    );

    expect(await isReady()).toBe(false);
  });
});
