import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** Espera maxima de la comprobacion. Cubre a una base de datos que no responde. */
export const READINESS_TIMEOUT_MS = 3_000;

/**
 * Columnas que las entidades usan y la base de datos no tiene.
 *
 * Solo mira lo que FALTA. Lo que sobra es normal: tras una migracion que agrega
 * una columna, la release anterior tiene que poder volver a arrancar.
 */
const MISSING_COLUMNS_SQL = `
SELECT wanted.table_name || '.' || wanted.column_name AS "column"
FROM unnest($1::text[], $2::text[], $3::text[])
  AS wanted(schema_name, table_name, column_name)
WHERE NOT EXISTS (
  SELECT 1
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = COALESCE(wanted.schema_name, current_schema())
    AND c.relname = wanted.table_name
    AND a.attname = wanted.column_name
    AND a.attnum > 0
    AND NOT a.attisdropped
)`;

/**
 * Si esta instancia puede atender peticiones, que no es lo mismo que estar viva:
 * el proceso puede responder HTTP con PostgreSQL caido, o con una base a la que
 * le falta la migracion de esta version.
 *
 * Es lo que decide si un despliegue se da por bueno o se vuelve a la release
 * anterior. El motivo de un fallo va al log del servidor y nunca a la respuesta,
 * que es publica.
 */
@Injectable()
export class ReadinessService {
  private readonly logger = new Logger(ReadinessService.name);

  /** El esquema no pierde columnas solo: comprobado una vez, basta `SELECT 1`. */
  private schemaVerified = false;

  private lastProblem: string | null = null;

  /**
   * Comprobacion en curso, compartida por las peticiones simultaneas. La ruta no
   * exige autenticacion: asi nunca ocupa mas de una conexion del pool.
   */
  private inFlight: Promise<string | null> | null = null;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async isReady(): Promise<boolean> {
    const problem = await this.withTimeout(this.check());

    if (problem !== this.lastProblem) {
      // Solo los cambios: un sondeo cada pocos segundos no debe llenar el log.
      if (problem) this.logger.error(`Not ready: ${problem}`);
      else this.logger.log('Ready again');
    }

    this.lastProblem = problem;

    return problem === null;
  }

  private check(): Promise<string | null> {
    this.inFlight ??= this.findProblem().finally(() => {
      this.inFlight = null;
    });

    return this.inFlight;
  }

  private async findProblem(): Promise<string | null> {
    try {
      if (this.schemaVerified) {
        await this.dataSource.query('SELECT 1');
        return null;
      }

      const missing = await this.missingColumns();

      if (missing.length > 0)
        return `the database schema lacks ${missing.join(', ')}; apply the pending migration`;

      this.schemaVerified = true;
      return null;
    } catch (error) {
      // Sin el mensaje del driver: puede llevar el host o el usuario.
      const { code, name } = error as { code?: string; name?: string };
      return `PostgreSQL check failed (${code ?? name ?? 'unknown error'})`;
    }
  }

  private async missingColumns(): Promise<string[]> {
    const columns = this.dataSource.entityMetadatas.flatMap((entity) =>
      entity.columns
        .filter((column) => !column.isVirtualProperty)
        .map((column) => [
          entity.schema ?? null,
          entity.tableName,
          column.databaseName,
        ]),
    );

    const rows: { column: string }[] = await this.dataSource.query(
      MISSING_COLUMNS_SQL,
      [0, 1, 2].map((field) => columns.map((column) => column[field])),
    );

    return rows.map((row) => row.column);
  }

  private async withTimeout(
    check: Promise<string | null>,
  ): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;

    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(`PostgreSQL did not answer in ${READINESS_TIMEOUT_MS} ms`),
        READINESS_TIMEOUT_MS,
      );
    });

    try {
      return await Promise.race([check, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
