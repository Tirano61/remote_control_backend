import 'reflect-metadata';
import { join } from 'path';
import { runSchemaMigrations } from '../src/database/schema-migrations/schema-migrations.cli';

/**
 * Aplica a la base de PRODUCCION las migraciones revisadas de `migrations/`.
 *
 *   npm run db:migrate:production -- --check
 *   npm run db:migrate:production -- --execute --confirm <token de --check>
 *   npm run db:migrate:production -- --verify
 *
 * A proposito NO carga ningun `.env` ni lee `DATABASE_URL` del proceso: la
 * conexion sale solo de `.env.production` (o de `--env-file`), y el `.env` de
 * desarrollo solo se usa para demostrar que produccion es otra base. Guia:
 * migrations/README.md. La logica, y sus pruebas, estan en
 * `src/database/schema-migrations/`.
 */
void runSchemaMigrations(process.argv.slice(2), {
  repoRoot: join(__dirname, '..'),
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
}).then((exitCode) => {
  process.exitCode = exitCode;
});
