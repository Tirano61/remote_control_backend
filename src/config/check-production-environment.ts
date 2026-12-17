import { readFileSync } from 'fs';
import {
  checkProductionEnvironment,
  MAX_ENVIRONMENT_FILE_BYTES,
  parseEnvironmentFile,
} from './production-environment';

/**
 * Comprueba el fichero de variables del servidor sin arrancar nada, sin conectar
 * con PostgreSQL y sin imprimir ningun secreto. En el VPS, como root, con la
 * release activa:
 *
 *   runuser -u rc-backend -- node /opt/teamviewer-propio/backend/current/dist/config/check-production-environment.js \
 *     < /etc/teamviewer-propio/backend.env
 *
 * El fichero llega por la entrada estandar, abierto por root: asi el codigo de la
 * release corre como `rc-backend` y no como root, y el secreto no pasa por los
 * argumentos ni por otro fichero. Guia: docs/PRODUCTION_ENVIRONMENT.md.
 *
 * Sale con 0 si el backend arrancaria (puede haber avisos), con 1 si no, y con 2
 * si no recibio un fichero.
 */

export const EXIT_ENVIRONMENT_OK = 0;
export const EXIT_ENVIRONMENT_INVALID = 1;
export const EXIT_ENVIRONMENT_USAGE = 2;

export const runProductionEnvironmentCheck = (
  content: string | null,
  out: (line: string) => void,
): number => {
  if (content === null) {
    out(
      'Give the file on the standard input: runuser -u rc-backend -- node dist/config/check-production-environment.js < /etc/teamviewer-propio/backend.env',
    );
    return EXIT_ENVIRONMENT_USAGE;
  }

  if (Buffer.byteLength(content) > MAX_ENVIRONMENT_FILE_BYTES) {
    out(
      `The input is larger than ${MAX_ENVIRONMENT_FILE_BYTES} bytes: it is not an environment file.`,
    );
    return EXIT_ENVIRONMENT_USAGE;
  }

  const file = parseEnvironmentFile(content);
  const report = checkProductionEnvironment(file.values);
  const errors = [...file.errors, ...report.errors];
  const warnings = [
    ...file.duplicates.map(
      (name) => `${name} is written more than once: only the last one counts.`,
    ),
    ...report.warnings,
  ];

  out(
    'Production environment, as the service would see it (NODE_ENV=production):',
  );
  report.summary.forEach((line) => out(`  ${line}`));
  errors.forEach((line) => out(`ERROR: ${line}`));
  warnings.forEach((line) => out(`WARNING: ${line}`));
  out(
    errors.length > 0
      ? `Result: ${errors.length} error(s). The backend would not start, or the file must not stay like this.`
      : `Result: the backend would start with this file${warnings.length > 0 ? `, with ${warnings.length} warning(s) to review` : ''}.`,
  );

  return errors.length > 0 ? EXIT_ENVIRONMENT_INVALID : EXIT_ENVIRONMENT_OK;
};

if (require.main === module) {
  // Un terminal no es un fichero: sin `<` esperaria para siempre a que se escriba.
  const content = process.stdin.isTTY ? null : readFileSync(0, 'utf8');

  process.exitCode = runProductionEnvironmentCheck(content, (line) =>
    console.log(line),
  );
}
