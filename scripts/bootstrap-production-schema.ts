import 'reflect-metadata';
import { join } from 'path';
import { runSchemaBootstrap } from '../src/database/schema-bootstrap/schema-bootstrap.cli';

/**
 * Crea por primera vez el esquema de produccion en una base VACIA.
 *
 *   npm run db:bootstrap:production -- --check
 *   npm run db:bootstrap:production -- --execute --confirm <token de --check>
 *   npm run db:bootstrap:production -- --verify
 *
 * A proposito NO carga ningun `.env` ni lee `DATABASE_URL` del proceso: la
 * conexion sale solo de `.env.production` (o de `--env-file`), y el `.env` de
 * desarrollo solo se usa para demostrar que produccion es otra base. Guia:
 * docs/PRODUCTION_DATABASE_BOOTSTRAP.md. La logica, y sus pruebas, estan en
 * `src/database/schema-bootstrap/`.
 */
void runSchemaBootstrap(process.argv.slice(2), {
  repoRoot: join(__dirname, '..'),
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
}).then((exitCode) => {
  process.exitCode = exitCode;
});
