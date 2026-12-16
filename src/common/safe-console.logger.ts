import { ConsoleLogger } from '@nestjs/common';

/** Lo que anaden TypeORM y `pg` a un error de base de datos. */
interface QueryError extends Error {
  code?: unknown;
  table?: unknown;
  constraint?: unknown;
}

const isQueryError = (value: unknown): value is QueryError =>
  value instanceof Error && ('driverError' in value || 'parameters' in value);

/**
 * Un error de base de datos sin los datos de la consulta.
 *
 * `QueryFailedError` lleva los parametros enlazados, y PostgreSQL pone la fila
 * entera en `detail`: al fallar un alta de usuario, el log acababa con su email
 * y el hash de su contrasena; al fallar un enrolamiento, con el de la
 * credencial. Para diagnosticar bastan el codigo, la tabla, la restriccion y la
 * traza.
 */
export const describeQueryError = (error: QueryError): string => {
  const facts = (['code', 'table', 'constraint'] as const)
    .filter((key) => typeof error[key] === 'string')
    .map((key) => `${key}: ${error[key] as string}`);

  return (
    (facts.length > 0 ? `[${facts.join(', ')}] ` : '') +
    (error.stack ?? `${error.name}: ${error.message}`)
  );
};

/**
 * Logger de la aplicacion.
 *
 * Va aqui y no en cada `catch` porque la mayoria de estos errores no los captura
 * nadie: los imprime el propio Nest (HTTP y Socket.IO), que muestra el objeto
 * completo.
 */
export class SafeConsoleLogger extends ConsoleLogger {
  error(message: unknown, ...optionalParams: unknown[]): void {
    super.error(
      isQueryError(message) ? describeQueryError(message) : message,
      ...optionalParams,
    );
  }
}
