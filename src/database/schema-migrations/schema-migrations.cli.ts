import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, QueryRunner } from 'typeorm';
import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import { buildTypeOrmOptions } from '../../config/database.config';
import {
  describeIdentity,
  readReferenceIdentity,
} from '../schema-bootstrap/schema-bootstrap.cli';
import {
  compareIdentities,
  createStatementGuard,
  IDENTITY_SQL,
  rowsProblem,
  ServerIdentity,
  StatementGuard,
  VerificationReport,
  verifySchema,
} from '../schema-bootstrap/schema-bootstrap.database';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../schema-bootstrap/schema-bootstrap.entities';
import {
  assertNoAmbientConnection,
  assertTransport,
  connectionSecrets,
  createRedactor,
  DatabaseTarget,
  describeTransport,
  describeTransportForHumans,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_VERIFICATION_FAILED,
  loadEnvFile,
  parseDatabaseTarget,
  readDatabaseUrl,
  sameDatabaseOffline,
  SchemaBootstrapError,
  Transport,
} from '../schema-bootstrap/schema-bootstrap.target';
import {
  CatalogChange,
  SCHEMA_MIGRATIONS,
  SchemaMigration,
} from './schema-migrations.registry';

/**
 * `npm run db:migrate:production`: aplica a mano, a la base de PRODUCCION, las
 * migraciones revisadas de `migrations/` que le falten.
 *
 * - la conexion sale SOLO de `.env.production` (o de `--env-file`); si el
 *   proceso tiene `DATABASE_URL` o `PG*`, se detiene;
 * - demuestra que no es la base de desarrollo (por URL y por la identidad del
 *   propio servidor), y que la conexion va cifrada con el certificado validado;
 * - el estado de cada migracion sale del catalogo (`schema-migrations.registry`):
 *   pendiente, aplicada o a medias. A medias no se toca;
 * - `--check` no cambia nada: muestra el SQL que aplicaria y da un token, que
 *   cubre esta base, las migraciones pendientes y el contenido de sus ficheros;
 * - `--execute --confirm <token>` repite todo y aplica cada migracion en SU
 *   transaccion, bajo un cerrojo, con el cuerpo del fichero tal cual. Antes del
 *   COMMIT comprueba que el catalogo quedo como la migracion declara; si no,
 *   ROLLBACK;
 * - `--verify` (y el final de `--execute`) compara el esquema entero con las
 *   entidades. Las filas no cuentan: es una base en uso.
 *
 * Nunca usa `synchronize`, nunca crea el esquema (eso es
 * `npm run db:bootstrap:production`) y nadie lo ejecuta solo: ni el backend, ni
 * el despliegue. Guia: migrations/README.md.
 */

export const MIGRATION_COMMAND = 'npm run db:migrate:production --';

/** `application_name` de sus conexiones: se reconocen en `pg_stat_activity`. */
export const MIGRATION_APPLICATION_NAME = 'rc-schema-migrations';

/**
 * Cerrojo consultivo de TRANSACCION ('RCMG', 1): dos ejecuciones a la vez no
 * aplican dos veces lo mismo. De transaccion, porque el pooler de Neon no
 * conserva los de sesion.
 */
export const SCHEMA_MIGRATION_LOCK: readonly [number, number] = [0x52434d47, 1];

export const MIGRATION_USAGE = `Usage:
  ${MIGRATION_COMMAND} --check                     inspect production, show the pending SQL and a confirmation token (changes nothing)
  ${MIGRATION_COMMAND} --execute --confirm <token> repeat every check and apply the pending migrations
  ${MIGRATION_COMMAND} --verify                    state of every migration, and the schema against the entities (changes nothing)

Options:
  --env-file <path>       production file (default: .env.production in the repository)
  --dev-env-file <path>   development file, to prove production is another database (default: .env)

Details: migrations/README.md`;

export type MigrationMode = 'check' | 'execute' | 'verify';

export interface MigrationArguments {
  readonly mode: MigrationMode;
  readonly confirm: string | null;
  readonly envFile: string;
  readonly devEnvFile: string;
}

const MODES: Record<string, MigrationMode> = {
  '--check': 'check',
  '--execute': 'execute',
  '--verify': 'verify',
};

export const parseMigrationArguments = (
  argv: readonly string[],
  repoRoot: string,
): MigrationArguments => {
  const modes: MigrationMode[] = [];
  let confirm: string | null = null;
  let envFile = join(repoRoot, '.env.production');
  let devEnvFile = join(repoRoot, '.env');

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (MODES[argument]) {
      modes.push(MODES[argument]);
      continue;
    }

    if (['--confirm', '--env-file', '--dev-env-file'].includes(argument)) {
      const value = argv[index + 1];

      if (value === undefined || value.startsWith('--'))
        throw new SchemaBootstrapError(
          `${argument} needs a value.\n\n${MIGRATION_USAGE}`,
        );

      index += 1;

      if (argument === '--confirm') confirm = value;
      else if (argument === '--env-file') envFile = value;
      else devEnvFile = value;
      continue;
    }

    throw new SchemaBootstrapError(
      `Unknown argument: ${argument.startsWith('--') ? argument : '(a value without an option)'}\n\n${MIGRATION_USAGE}`,
    );
  }

  if (modes.length !== 1)
    throw new SchemaBootstrapError(
      `Give exactly one of --check, --execute or --verify.\n\n${MIGRATION_USAGE}`,
    );

  const [mode] = modes;

  if (confirm !== null && mode !== 'execute')
    throw new SchemaBootstrapError('--confirm only goes with --execute.');

  return { mode, confirm, envFile, devEnvFile };
};

/**
 * Las opciones de fichero que no son las de por defecto, para repetirlas en el
 * comando que imprime `--check`: sin ellas, `--execute` buscaria otros ficheros.
 */
export const fileOptions = (
  args: MigrationArguments,
  repoRoot: string,
): string => {
  const defaults = parseMigrationArguments(['--check'], repoRoot);

  return [
    args.envFile !== defaults.envFile ? ` --env-file "${args.envFile}"` : '',
    args.devEnvFile !== defaults.devEnvFile
      ? ` --dev-env-file "${args.devEnvFile}"`
      : '',
  ].join('');
};

// ---------------------------------------------------------------------------
// Ficheros
// ---------------------------------------------------------------------------

/** Una sentencia que abre, cierra o divide una transaccion. */
const TRANSACTION_CONTROL =
  /^(COMMIT|ROLLBACK|ABORT|SAVEPOINT|RELEASE|START\s+TRANSACTION|PREPARE\s+TRANSACTION)(\s|$)|^(BEGIN|END)(\s+(TRANSACTION|WORK))?$/i;

/**
 * Lo que se ejecuta de un fichero: todo lo que hay entre su `BEGIN;` y su
 * `COMMIT;`, tal cual. La transaccion la abre y la cierra el ejecutor, para
 * tomar el cerrojo dentro y comprobar el resultado antes del COMMIT.
 *
 * El fichero tiene que ser exactamente: comentarios `--`, una linea `BEGIN;`,
 * las sentencias, una linea `COMMIT;` y comentarios. Dentro no puede haber otro
 * control de transaccion (se cerraria antes de tiempo) ni `CONCURRENTLY` (no
 * corre dentro de una transaccion).
 */
export const migrationBody = (sql: string, file: string): string => {
  const lines = sql.replace(/\r\n?/g, '\n').split('\n');
  const code = lines
    .map((text, index) => ({ text: text.trim(), index }))
    .filter(({ text }) => text !== '' && !text.startsWith('--'));
  const first = code[0];
  const last = code[code.length - 1];

  if (
    !first ||
    !/^BEGIN;$/i.test(first.text) ||
    !/^COMMIT;$/i.test(last.text) ||
    code.length < 3
  )
    throw new SchemaBootstrapError(
      `${file} is not a migration this command applies: it has to be a line "BEGIN;", the statements and a line "COMMIT;" (comments with -- around them are fine).`,
    );

  const body = lines.slice(first.index + 1, last.index).join('\n');
  const statements = body
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
  const control = statements.find((statement) =>
    TRANSACTION_CONTROL.test(statement),
  );

  if (control)
    throw new SchemaBootstrapError(
      `${file} controls the transaction itself between its BEGIN and COMMIT (${control.split(/\s+/)[0].toUpperCase()}): the command could not take its lock and check the result before committing.`,
    );

  if (statements.some((statement) => /\bCONCURRENTLY\b/i.test(statement)))
    throw new SchemaBootstrapError(
      `${file} uses CONCURRENTLY, which cannot run inside a transaction: apply that statement by hand, on its own.`,
    );

  return body.trim();
};

export interface LoadedMigration {
  readonly migration: SchemaMigration;
  readonly body: string;
  /** SHA-256 del fichero entero: entra en el token. */
  readonly sha256: string;
}

export const loadMigrations = (
  repoRoot: string,
  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS,
): LoadedMigration[] =>
  migrations.map((migration) => {
    let content: Buffer;

    try {
      content = readFileSync(join(repoRoot, migration.file));
    } catch {
      throw new SchemaBootstrapError(
        `The file of migration ${migration.name} does not exist: ${migration.file}`,
      );
    }

    return {
      migration,
      body: migrationBody(content.toString('utf8'), migration.file),
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  });

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

const CATALOG_SQL = `
SELECT w.ord::int AS "ord",
       CASE w.kind
         WHEN 'table' THEN EXISTS (
           SELECT 1
             FROM pg_catalog.pg_class c
            WHERE c.relnamespace = to_regnamespace(current_schema())
              AND c.relname = w.tbl AND c.relkind IN ('r', 'p'))
         WHEN 'column' THEN EXISTS (
           SELECT 1
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
            WHERE c.relnamespace = to_regnamespace(current_schema())
              AND c.relname = w.tbl AND a.attname = w.name
              AND a.attnum > 0 AND NOT a.attisdropped)
         WHEN 'index' THEN EXISTS (
           SELECT 1
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
             JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
            WHERE c.relnamespace = to_regnamespace(current_schema())
              AND c.relname = w.tbl AND ic.relname = w.name)
         WHEN 'constraint' THEN EXISTS (
           SELECT 1
             FROM pg_catalog.pg_constraint k
             JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
            WHERE c.relnamespace = to_regnamespace(current_schema())
              AND c.relname = w.tbl AND k.conname = w.name)
       END AS "present"
FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS w(kind, tbl, name, ord)
ORDER BY w.ord`;

const TABLES_SQL = `
SELECT t.name AS "table",
       c.oid IS NOT NULL AS "exists",
       COALESCE(pg_has_role(c.relowner, 'USAGE'), false) AS "owned"
FROM unnest($1::text[]) AS t(name)
LEFT JOIN pg_catalog.pg_class c
       ON c.relname = t.name
      AND c.relkind IN ('r', 'p')
      AND c.relnamespace = to_regnamespace(current_schema())
ORDER BY t.name`;

const LOCKERS_SQL = `
SELECT count(DISTINCT l.pid)::int AS "sessions"
FROM pg_catalog.pg_locks l
JOIN pg_catalog.pg_class c ON c.oid = l.relation
WHERE l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
  AND c.relnamespace = to_regnamespace(current_schema())
  AND c.relname = ANY($1::text[])
  AND l.pid <> pg_backend_pid()`;

export type MigrationState = 'pending' | 'applied' | 'partial';

export interface ObservedChange {
  readonly change: CatalogChange;
  readonly present: boolean;
}

export interface MigrationStatus {
  readonly loaded: LoadedMigration;
  readonly state: MigrationState;
  readonly observed: readonly ObservedChange[];
}

/** Pendiente si todo esta como antes; aplicada si todo esta como despues. */
export const classifyMigration = (
  observed: readonly ObservedChange[],
): MigrationState => {
  const done = observed.map(
    ({ change, present }) => present === (change.change === 'adds'),
  );

  if (done.every(Boolean)) return 'applied';
  if (done.every((value) => !value)) return 'pending';
  return 'partial';
};

const describeChange = ({ change, present }: ObservedChange): string =>
  `${change.kind} ${change.kind === 'table' ? change.table : `${change.table}.${change.name}`} ${present ? 'exists' : 'does not exist'} (the migration ${change.change === 'adds' ? 'creates' : 'removes'} it)`;

type Query = <T>(sql: string, parameters?: unknown[]) => Promise<T[]>;

const onRunner =
  (runner: QueryRunner): Query =>
  async <T>(sql: string, parameters?: unknown[]) =>
    (await runner.query(sql, parameters)) as T[];

const readStatuses = async (
  query: Query,
  loaded: readonly LoadedMigration[],
): Promise<MigrationStatus[]> => {
  const changes = loaded.flatMap(({ migration }) => migration.changes);
  const rows = await query<{ ord: number; present: boolean }>(CATALOG_SQL, [
    changes.map(({ kind }) => kind),
    changes.map(({ table }) => table),
    changes.map(({ name }) => name),
  ]);
  let offset = 0;

  return loaded.map((item) => {
    const observed = item.migration.changes.map((change, index) => ({
      change,
      present: rows[offset + index].present,
    }));

    offset += item.migration.changes.length;

    return { loaded: item, state: classifyMigration(observed), observed };
  });
};

export interface TableAccess {
  readonly table: string;
  readonly exists: boolean;
  readonly owned: boolean;
}

interface Inspection {
  readonly transport: Transport;
  readonly identity: ServerIdentity;
  readonly statuses: MigrationStatus[];
  readonly tables: TableAccess[];
  /** Otras sesiones con algun lock sobre esas tablas en este momento. */
  readonly lockers: number;
}

const touchedTables = (loaded: readonly LoadedMigration[]): string[] =>
  [
    ...new Set(
      loaded.flatMap(({ migration }) =>
        migration.changes.map(({ table }) => table),
      ),
    ),
  ].sort();

/**
 * Las tablas que CREAN estas migraciones. Mientras estan pendientes no existen
 * ni tienen dueno: en lugar de serlo, el rol necesita crear en el esquema.
 */
export const createdTables = (
  loaded: readonly LoadedMigration[],
): Set<string> =>
  new Set(
    loaded.flatMap(({ migration }) =>
      migration.changes
        .filter(({ kind, change }) => kind === 'table' && change === 'adds')
        .map(({ table }) => table),
    ),
  );

/** Identidad y estado en una transaccion READ ONLY. */
const inspect = async (
  dataSource: DataSource,
  loaded: readonly LoadedMigration[],
): Promise<Inspection> => {
  const runner = dataSource.createQueryRunner();

  try {
    const client = (await runner.connect()) as {
      connection?: { stream?: unknown };
    };
    const transport = describeTransport(client.connection?.stream);
    const query = onRunner(runner);

    await runner.query('START TRANSACTION READ ONLY');

    try {
      const [identity] = await query<ServerIdentity>(IDENTITY_SQL);
      const tables = touchedTables(loaded);
      const statuses =
        identity.schema === null ? [] : await readStatuses(query, loaded);
      const access =
        identity.schema === null
          ? []
          : await query<TableAccess>(TABLES_SQL, [tables]);
      const [{ sessions }] =
        identity.schema === null
          ? [{ sessions: 0 }]
          : await query<{ sessions: number }>(LOCKERS_SQL, [tables]);

      await runner.query('COMMIT');

      return {
        transport,
        identity,
        statuses,
        tables: access,
        lockers: sessions,
      };
    } catch (error) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await runner.release();
  }
};

/**
 * Lo que el usuario confirma: ESTA base (por su identidad), ESTAS migraciones
 * pendientes y el contenido EXACTO de sus ficheros. Si algo cambia entre
 * `--check` y `--execute`, el token deja de valer.
 */
export const migrationToken = (
  target: DatabaseTarget,
  identity: ServerIdentity,
  pending: readonly LoadedMigration[],
): string => {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        purpose: 'schema-migrations',
        target: target.fingerprint,
        database: identity.database,
        databaseOid: identity.databaseOid,
        systemIdentifier: identity.systemIdentifier,
        neonTimeline: identity.neonTimeline,
        schema: identity.schema,
        pending: pending.map(({ migration, sha256 }) => [
          migration.name,
          sha256,
        ]),
      }),
    )
    .digest('hex')
    .slice(0, 12);

  return `${identity.database.replace(/[^A-Za-z0-9_-]/g, '_')}-migrate-${digest}`;
};

// ---------------------------------------------------------------------------
// Aplicacion
// ---------------------------------------------------------------------------

/**
 * Una migracion, en SU transaccion: cerrojo, sigue pendiente, el cuerpo del
 * fichero (que trae su `lock_timeout`), el catalogo como la migracion declara y
 * COMMIT. Cualquier fallo: ROLLBACK, y la base queda como estaba.
 */
const applyMigration = async (
  dataSource: DataSource,
  guard: StatementGuard,
  loaded: LoadedMigration,
): Promise<void> => {
  const runner = dataSource.createQueryRunner();

  await runner.connect();

  try {
    await runner.query('START TRANSACTION');

    try {
      await runner.query("SET LOCAL statement_timeout = '120s'");
      await runner.query(
        "SET LOCAL idle_in_transaction_session_timeout = '60s'",
      );

      const [{ locked }] = (await runner.query(
        'SELECT pg_try_advisory_xact_lock($1, $2) AS "locked"',
        [...SCHEMA_MIGRATION_LOCK],
      )) as { locked: boolean }[];

      if (!locked)
        throw new SchemaBootstrapError(
          'Another run of this command is applying migrations to this database right now.',
        );

      const [before] = await readStatuses(onRunner(runner), [loaded]);

      if (before.state !== 'pending')
        throw new SchemaBootstrapError(
          `${loaded.migration.name} is no longer pending (${before.state}): something changed the schema after the checks.`,
        );

      // El cuerpo revisado, y solo durante esta llamada.
      guard.authorize([loaded.body]);

      try {
        await runner.query(loaded.body);
      } finally {
        guard.revoke();
      }

      const [after] = await readStatuses(onRunner(runner), [loaded]);

      if (after.state !== 'applied')
        throw new SchemaBootstrapError(
          `After running ${loaded.migration.file} the catalog is not what the migration declares: ${after.observed
            .filter(
              ({ change, present }) => present !== (change.change === 'adds'),
            )
            .map(describeChange)
            .join('; ')}.`,
        );

      await runner.query('COMMIT');
    } catch (error) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await runner.release();
  }
};

// ---------------------------------------------------------------------------
// Salida
// ---------------------------------------------------------------------------

/** Los problemas del ESQUEMA: las filas de una base en uso no lo son. */
export const schemaProblems = (report: VerificationReport): string[] => {
  const data = new Set(
    Object.entries(report.rows).map(([table, rows]) =>
      rowsProblem(table, rows),
    ),
  );

  return report.problems.filter((problem) => !data.has(problem));
};

const describeStatuses = (statuses: readonly MigrationStatus[]): string[] => {
  // Columna alineada aunque un nombre sea largo.
  const width = Math.max(
    34,
    ...statuses.map(({ loaded }) => loaded.migration.name.length + 1),
  );

  return [
    'Migrations (from the catalog):',
    ...statuses.flatMap(({ loaded, state, observed }) => [
      `  ${loaded.migration.name.padEnd(width)} ${state === 'partial' ? 'PARTIAL: neither before nor after' : state}`,
      ...(state === 'partial'
        ? observed.map((item) => `    ${describeChange(item)}`)
        : []),
    ]),
  ];
};

const describeVerification = (
  report: VerificationReport,
  statuses: readonly MigrationStatus[],
): string[] => {
  const problems = schemaProblems(report);

  return [
    'Verification (read only):',
    `  Migrations:          ${statuses.map(({ loaded, state }) => `${loaded.migration.name} ${state}`).join(', ')}`,
    `  Tables:              ${report.tables}; ${report.columns} columns; ${report.indexes} indexes (${report.uniqueIndexes} unique, ${report.partialIndexes} partial); ${report.uniqueConstraints} unique and ${report.checks} check constraints; ${report.foreignKeys} foreign keys`,
    `  Rows:                ${Object.entries(report.rows)
      .map(([table, count]) => `${table} ${count}`)
      .join(', ')}`,
    `  Pending (TypeORM):   ${report.pending.length} statement(s)`,
    ...report.pending.map((sql) => `    ${sql}`),
    ...problems.map((problem) => `  PROBLEM: ${problem}`),
    problems.length === 0 && statuses.every(({ state }) => state === 'applied')
      ? 'Result: every migration is applied and the schema is the one of this code. The rows are the data of the database.'
      : `Result: ${problems.length} problem(s) in the schema${statuses.some(({ state }) => state !== 'applied') ? ', and not every migration is applied' : ''}.`,
  ];
};

const verificationPassed = (
  report: VerificationReport,
  statuses: readonly MigrationStatus[],
): boolean =>
  schemaProblems(report).length === 0 &&
  report.pending.length === 0 &&
  statuses.every(({ state }) => state === 'applied');

/** Mensaje de un error, sin la pila ni el objeto (pueden llevar la conexion). */
const describeError = (error: unknown): string => {
  if (error instanceof SchemaBootstrapError) return error.message;

  if (error instanceof Error) {
    const { code } = error as { code?: unknown };

    if (code === '55P03')
      return `${error.message} (PostgreSQL code 55P03): another transaction held a lock on the tables for longer than the migration waits. Nothing was changed by it; run --check and try again in a moment.`;

    return typeof code === 'string'
      ? `${error.message} (PostgreSQL/driver code ${code})`
      : error.message;
  }

  return String(error);
};

const CONNECTION_TIMEOUT_MS = 20_000;

/**
 * Las opciones con las que arranca el backend en produccion (`synchronize: false`,
 * sin extensiones, TLS verificado), las entidades explicitas, una conexion y el
 * guardia como logger: solo salen lecturas, el control de la transaccion y,
 * mientras se aplica, el cuerpo del fichero revisado.
 */
const openTarget = async (
  target: DatabaseTarget,
  guard: StatementGuard,
): Promise<DataSource> => {
  const production = buildTypeOrmOptions({
    DATABASE_URL: target.url,
    NODE_ENV: 'production',
  }) as PostgresConnectionOptions;

  if (
    production.synchronize ||
    production.migrationsRun ||
    production.dropSchema
  )
    throw new SchemaBootstrapError(
      'The production TypeORM options would change the schema on their own: refusing to go on.',
    );

  const dataSource = new DataSource({
    ...production,
    entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    installExtensions: false,
    applicationName: MIGRATION_APPLICATION_NAME,
    logger: guard.logger,
    extra: { max: 1, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS },
  });

  await dataSource.initialize();

  return dataSource;
};

export interface SchemaMigrationOptions {
  /** Raiz del repositorio: ficheros de variables y de migraciones. */
  readonly repoRoot: string;
  /** Entorno del proceso, solo para detectar variables que cambiarian la conexion. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Cada sentencia enviada a la base de produccion, ya autorizada (pruebas). */
  readonly onStatement?: (sql: string) => void;
  /** Otra lista de migraciones (pruebas). */
  readonly migrations?: readonly SchemaMigration[];
}

/**
 * Nunca lanza: devuelve el codigo de salida. Todo lo que imprime pasa por el
 * redactor, que oculta las dos URL, sus usuarios, contrasenas y hosts.
 *
 *   0  --check: nada que aplicar o listo para aplicar; --execute: aplicado y
 *      verificado; --verify: todo aplicado y el esquema es el de las entidades
 *   1  algo no se cumple o fallo: la migracion en curso no se aplico
 *   4  la verificacion encontro diferencias
 */
export const runSchemaMigrations = async (
  argv: readonly string[],
  options: SchemaMigrationOptions,
): Promise<number> => {
  let redact = (text: string): string => text;
  const print = (line = '') => options.out(redact(line));
  let dataSource: DataSource | null = null;

  try {
    const args = parseMigrationArguments(argv, options.repoRoot);

    // Antes de leer ningun fichero ni conectar: sin token no hay ejecucion.
    if (args.mode === 'execute' && !args.confirm)
      throw new SchemaBootstrapError(
        '--execute needs --confirm <token>. Run --check, review what it prints, and pass the token it gives.',
      );

    assertNoAmbientConnection(options.env);

    const loaded = loadMigrations(options.repoRoot, options.migrations);
    const productionFile = loadEnvFile(args.envFile, 'production');
    const developmentFile = loadEnvFile(args.devEnvFile, 'development');
    const productionUrl = readDatabaseUrl(productionFile, 'production');
    const developmentUrl = readDatabaseUrl(developmentFile, 'development');

    redact = createRedactor([
      ...connectionSecrets(productionUrl),
      ...connectionSecrets(developmentUrl),
    ]);

    const target = parseDatabaseTarget(productionUrl, 'production');
    const reference = parseDatabaseTarget(developmentUrl, 'development');

    if (sameDatabaseOffline(target, reference))
      throw new SchemaBootstrapError(
        'The production and development files point to the same database. Nothing was done.',
      );

    print(
      `Production schema migrations: ${
        {
          check: 'inspection (--check), changes nothing',
          execute: 'application (--execute)',
          verify: 'verification (--verify), changes nothing',
        }[args.mode]
      }`,
    );
    print(`Production file:    ${productionFile.path}`);
    print(`Development file:   ${developmentFile.path}`);
    print(
      '  The connection is read from these files only; the process environment is not used or changed.',
    );
    print();

    const referenceIdentity = await readReferenceIdentity(
      reference,
      MIGRATION_APPLICATION_NAME,
    );
    const guard = createStatementGuard(options.onStatement);

    dataSource = await openTarget(target, guard);

    const { transport, identity, statuses, tables, lockers } = await inspect(
      dataSource,
      loaded,
    );

    assertTransport(target, transport, 'production');

    if (identity.database !== target.database)
      throw new SchemaBootstrapError(
        `The server says this connection is to database "${identity.database}", not "${target.database}" as the file says.`,
      );

    const comparison = compareIdentities(identity, referenceIdentity);

    print('Target: production');
    print(`  Database:          ${identity.database}`);
    print(`  Server:            ${target.label}`);
    print(
      `  Target id:         ${target.fingerprint} (development: ${reference.fingerprint})`,
    );
    print(`  PostgreSQL:        ${identity.serverVersion}`);
    print(
      `  TLS:               ${describeTransportForHumans(target, transport)}`,
    );
    print(`  Schema:            ${identity.schema ?? '(none)'}`);
    print(
      `  Server identity:   ${describeIdentity(identity)}; development: ${describeIdentity(referenceIdentity)}`,
    );
    print(
      `  vs development:    ${
        {
          different: 'another server',
          'same-server-other-database': 'same server, another database',
          'same-database': 'THE SAME DATABASE',
          unknown: 'cannot be told apart',
        }[comparison]
      }`,
    );

    if (comparison === 'same-database')
      throw new SchemaBootstrapError(
        'The production file reaches the same database as the development file (same server identity and database). Nothing was done.',
      );

    if (comparison === 'unknown')
      throw new SchemaBootstrapError(
        'The server does not expose an identity to prove that production is not the development database. Nothing was done.',
      );

    if (identity.schema === null)
      throw new SchemaBootstrapError(
        'The search_path of this connection resolves to no schema.',
      );

    const creatable = createdTables(loaded);

    print(
      `  Tables touched:    ${tables.map(({ table, exists, owned }) => `${table} ${!exists ? (creatable.has(table) ? '(not created yet: a migration creates it)' : 'DOES NOT EXIST') : owned ? '(owned by this role)' : '(NOT owned by this role)'}`).join(', ')}`,
    );
    print(
      `  Other sessions:    ${lockers} with a lock on them now${lockers > 0 ? ' (normal with the backend running; a migration waits for them at most its lock_timeout)' : ''}`,
    );
    print();
    describeStatuses(statuses).forEach((line) => print(line));
    print();

    if (args.mode === 'verify') {
      const report = await verifySchema(dataSource, identity.schema);

      describeVerification(report, statuses).forEach((line) => print(line));

      return verificationPassed(report, statuses)
        ? EXIT_OK
        : EXIT_VERIFICATION_FAILED;
    }

    const partial = statuses.filter(({ state }) => state === 'partial');

    if (partial.length > 0)
      throw new SchemaBootstrapError(
        `${partial.map(({ loaded: { migration } }) => migration.name).join(', ')} is neither applied nor pending: the schema is in a state no migration leaves it in, and this command does not touch it. Nothing was changed. npm run db:bootstrap:production -- --verify shows the differences.`,
      );

    const firstPending = statuses.findIndex(({ state }) => state === 'pending');

    if (
      firstPending >= 0 &&
      statuses.slice(firstPending).some(({ state }) => state === 'applied')
    )
      throw new SchemaBootstrapError(
        'A migration is applied after one that is still pending: they are applied in order, and this order is not one this command produced. Nothing was changed.',
      );

    const pending = statuses
      .filter(({ state }) => state === 'pending')
      .map(({ loaded: item }) => item);

    if (pending.length === 0) {
      print(
        'Nothing to apply: every migration is applied, and nothing was changed. --verify compares the whole schema with the entities.',
      );

      if (args.mode === 'execute')
        throw new SchemaBootstrapError(
          'The confirmation was for pending migrations, and there are none now: something changed since --check.',
        );

      return EXIT_OK;
    }

    if (identity.inRecovery)
      throw new SchemaBootstrapError(
        'The server is a read-only replica: migrations cannot be applied there.',
      );

    const pendingTables = touchedTables(pending);
    // Las que crea una migracion pendiente no existen todavia: no tienen dueno.
    const created = createdTables(pending);
    const unusable = tables.filter(
      ({ table, exists, owned }) =>
        pendingTables.includes(table) &&
        !created.has(table) &&
        (!exists || !owned),
    );

    if (unusable.length > 0)
      throw new SchemaBootstrapError(
        `The role of the production file does not own ${unusable.map(({ table }) => table).join(', ')}: only the owner can change a table. Use the URL of the owner (in Neon, <database>_owner). Nothing was changed.`,
      );

    if (created.size > 0 && !identity.canCreate)
      throw new SchemaBootstrapError(
        `The role of the production file cannot create tables in schema ${identity.schema}, and a pending migration creates ${[...created].sort().join(', ')}. Use the URL of the owner of the database (in Neon, <database>_owner). Nothing was changed.`,
      );

    const token = migrationToken(target, identity, pending);

    print(
      `${pending.length} migration(s) to apply, in this order, each in its own transaction:`,
    );
    for (const { migration, sha256, body } of pending) {
      print();
      print(`-- ${migration.name}   ${migration.file}   sha256 ${sha256}`);
      body.split('\n').forEach((line) => print(`   ${line}`));
    }
    print();

    if (args.mode === 'check') {
      print('Ready: every check passed. Nothing was changed.');
      print('After reviewing the above, the application is:');
      print(
        `  ${MIGRATION_COMMAND} --execute --confirm ${token}${fileOptions(args, options.repoRoot)}`,
      );

      return EXIT_OK;
    }

    if (args.confirm !== token)
      throw new SchemaBootstrapError(
        'The confirmation does not match this database, these migrations or their files: it was printed for another database, or something changed since --check. Nothing was changed; run --check again.',
      );

    for (const item of pending) {
      print(`Applying ${item.migration.name}...`);

      try {
        await applyMigration(dataSource, guard, item);
      } catch (error) {
        const done = pending.slice(0, pending.indexOf(item));

        print(
          `Not committed: ${item.migration.name} was rolled back, so it changed nothing${done.length > 0 ? ` (${done.map(({ migration }) => migration.name).join(', ')} stay applied)` : ''}. If the connection dropped during COMMIT itself, --check tells whether it is applied.`,
        );
        throw error;
      }

      print(`Committed: ${item.migration.name}.`);
    }

    print();

    const after = await inspect(dataSource, loaded);
    const report = await verifySchema(dataSource, identity.schema);

    describeVerification(report, after.statuses).forEach((line) => print(line));

    return verificationPassed(report, after.statuses)
      ? EXIT_OK
      : EXIT_VERIFICATION_FAILED;
  } catch (error) {
    options.err(redact(`Stopped: ${describeError(error)}`));

    return error instanceof SchemaBootstrapError
      ? error.exitCode
      : EXIT_REFUSED;
  } finally {
    // Siempre, tambien tras un error: ninguna conexion queda abierta.
    if (dataSource?.isInitialized)
      await dataSource.destroy().catch(() => undefined);
  }
};
