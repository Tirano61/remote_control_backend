import 'reflect-metadata';
import { config as loadDotEnv } from 'dotenv';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { resolveDatabaseSsl } from '../src/config/database.config';

/**
 * Muestra el SQL que le falta a una base de datos para tener el esquema de este
 * codigo. SOLO LECTURA: lo imprime y no ejecuta nada.
 *
 *   npm run schema:diff
 *
 * Es el punto de partida de una migracion (docs/GITHUB_ACTIONS_DEPLOYMENT.md):
 * en produccion el backend no toca el esquema. El SQL se revisa antes de usarlo;
 * TypeORM propone borrar lo que no conoce y no compara la condicion de los
 * indices parciales.
 *
 * Sale con 0 si no hay diferencias, con 2 si las hay y con 1 si falla.
 */

loadDotEnv();

const run = async (): Promise<number> => {
  const url = process.env.DATABASE_URL?.trim();

  if (!url) throw new Error('DATABASE_URL is not defined.');

  const dataSource = new DataSource({
    type: 'postgres',
    url,
    ssl: resolveDatabaseSsl(url),
    entities: [join(__dirname, '../src/**/*.entity.ts')],
    synchronize: false,
    installExtensions: false,
  });

  await dataSource.initialize();

  try {
    // El destino, sin credenciales: es facil tener otra DATABASE_URL en `.env`.
    console.log(`-- ${new URL(url).hostname}${new URL(url).pathname}`);

    const { upQueries } = await dataSource.driver.createSchemaBuilder().log();

    for (const { query, parameters } of upQueries)
      console.log(
        `${query};${parameters?.length ? ` -- ${JSON.stringify(parameters)}` : ''}`,
      );

    console.log(`-- ${upQueries.length} pending statement(s), none executed`);

    return upQueries.length > 0 ? 2 : 0;
  } finally {
    await dataSource.destroy();
  }
};

run()
  .then((code) => process.exit(code))
  .catch((error: Error) => {
    console.error(`schema:diff failed: ${error.message}`);
    process.exit(1);
  });
