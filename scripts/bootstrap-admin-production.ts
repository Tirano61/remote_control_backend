import 'reflect-metadata';
import { join } from 'path';
import { runProductionAdminBootstrap } from '../src/auth/bootstrap-admin-production';
import { createTerminalPrompt } from '../src/common/terminal-prompt';

/**
 * Crea el primer administrador de la base de PRODUCCION.
 *
 *   npm run bootstrap:admin:production -- --check
 *   npm run bootstrap:admin:production -- --execute --confirm <token de --check>
 *
 * A proposito NO carga ningun `.env` ni lee `DATABASE_URL` ni la contrasena del
 * proceso: la conexion sale solo de `.env.production` (o de `--env-file`), y el
 * administrador se pregunta en el terminal. Para desarrollo sigue
 * `npm run bootstrap:admin`. Guia: docs/PRODUCTION_ENVIRONMENT.md. La logica, y
 * sus pruebas, estan en `src/auth/bootstrap-admin-production.ts`.
 */
void runProductionAdminBootstrap(process.argv.slice(2), {
  repoRoot: join(__dirname, '..'),
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  // Con la entrada redirigida no se pregunta nada: la contrasena no se lee de
  // una tuberia ni de un fichero.
  prompt: process.stdin.isTTY
    ? createTerminalPrompt(process.stdin, process.stdout)
    : null,
}).then((exitCode) => {
  process.exitCode = exitCode;
});
