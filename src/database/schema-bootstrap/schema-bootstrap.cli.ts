import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import {
  buildTypeOrmOptions,
  resolveDatabaseSsl,
} from '../../config/database.config';
import {
  IDENTITY_SQL,
  PlannedStatement,
  SCHEMA_BOOTSTRAP_APPLICATION_NAME,
  ServerIdentity,
  StatementGuard,
  TargetState,
  VerificationReport,
  applyPlan,
  compareIdentities,
  confirmationToken,
  createStatementGuard,
  findBlockers,
  inspectTarget,
  isSchemaEmpty,
  planSchema,
  verifySchema,
} from './schema-bootstrap.database';
import {
  SCHEMA_BOOTSTRAP_ENTITIES,
  assertEntities,
} from './schema-bootstrap.entities';
import {
  DatabaseTarget,
  EXIT_NOT_EMPTY,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_VERIFICATION_FAILED,
  SchemaBootstrapError,
  assertNoAmbientConnection,
  assertTransport,
  connectionSecrets,
  createRedactor,
  describeTransport,
  describeTransportForHumans,
  fingerprint,
  loadEnvFile,
  parseDatabaseTarget,
  readDatabaseUrl,
  sameDatabaseOffline,
} from './schema-bootstrap.target';

export type SchemaBootstrapMode = 'check' | 'execute' | 'verify';

export interface SchemaBootstrapArguments {
  readonly mode: SchemaBootstrapMode;
  readonly confirm: string | null;
  readonly envFile: string;
  readonly devEnvFile: string;
}

export interface SchemaBootstrapOptions {
  /** Raiz del repositorio: los ficheros por defecto se buscan ahi, no en el cwd. */
  readonly repoRoot: string;
  /** Entorno del proceso, solo para detectar variables que cambiarian la conexion. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Cada sentencia enviada a la base de produccion, ya autorizada (pruebas). */
  readonly onStatement?: (sql: string) => void;
}

export const SCHEMA_BOOTSTRAP_COMMAND = 'npm run db:bootstrap:production --';

export const USAGE = `Usage:
  ${SCHEMA_BOOTSTRAP_COMMAND} --check                     inspect, plan and print a confirmation token (changes nothing)
  ${SCHEMA_BOOTSTRAP_COMMAND} --execute --confirm <token> repeat every check and create the schema
  ${SCHEMA_BOOTSTRAP_COMMAND} --verify                    compare the schema with the entities (changes nothing)

Options:
  --env-file <path>       production file (default: .env.production in the repository)
  --dev-env-file <path>   development file, to prove production is another database (default: .env)

Details: docs/PRODUCTION_DATABASE_BOOTSTRAP.md`;

const MODES: Record<string, SchemaBootstrapMode> = {
  '--check': 'check',
  '--execute': 'execute',
  '--verify': 'verify',
};

export const parseArguments = (
  argv: readonly string[],
  repoRoot: string,
): SchemaBootstrapArguments => {
  const modes: SchemaBootstrapMode[] = [];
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
          `${argument} needs a value.\n\n${USAGE}`,
        );

      index += 1;

      if (argument === '--confirm') confirm = value;
      else if (argument === '--env-file') envFile = value;
      else devEnvFile = value;
      continue;
    }

    throw new SchemaBootstrapError(`Unknown argument: ${argument}\n\n${USAGE}`);
  }

  if (modes.length !== 1)
    throw new SchemaBootstrapError(
      `Give exactly one of --check, --execute or --verify.\n\n${USAGE}`,
    );

  const [mode] = modes;

  if (confirm !== null && mode !== 'execute')
    throw new SchemaBootstrapError('--confirm only goes with --execute.');

  return { mode, confirm, envFile, devEnvFile };
};

/** Mensaje de un error, sin la pila ni el objeto (pueden llevar la conexion). */
const describeError = (error: unknown): string => {
  if (error instanceof SchemaBootstrapError) return error.message;

  if (error instanceof Error) {
    const { code } = error as { code?: unknown };

    return typeof code === 'string'
      ? `${error.message} (PostgreSQL/driver code ${code})`
      : error.message;
  }

  return String(error);
};

const CONNECTION_TIMEOUT_MS = 20_000;

/**
 * La base de desarrollo, solo para leer su identidad, en una transaccion READ
 * ONLY. Tambien la usa `npm run bootstrap:admin:production`.
 */
export const readReferenceIdentity = async (
  reference: DatabaseTarget,
  applicationName = SCHEMA_BOOTSTRAP_APPLICATION_NAME,
): Promise<ServerIdentity> => {
  const client = new Client({
    connectionString: reference.url,
    ssl: resolveDatabaseSsl(reference.url),
    application_name: applicationName,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });

  try {
    await client.connect();

    const { stream } = (
      client as unknown as { connection: { stream: unknown } }
    ).connection;

    assertTransport(reference, describeTransport(stream), 'development');

    await client.query('BEGIN READ ONLY');
    const { rows } = await client.query<ServerIdentity>(IDENTITY_SQL);
    await client.query('COMMIT');

    return rows[0];
  } finally {
    await client.end().catch(() => undefined);
  }
};

/**
 * La conexion a produccion: las opciones con las que arranca el backend en
 * produccion (`synchronize: false`, sin extensiones, TLS verificado), las
 * entidades explicitas, una sola conexion y el guardia como logger.
 */
const openTarget = async (
  target: DatabaseTarget,
  guard: StatementGuard,
): Promise<DataSource> => {
  // `autoLoadEntities` (opcion de Nest) se queda en el objeto: DataSource lo ignora.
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
    applicationName: SCHEMA_BOOTSTRAP_APPLICATION_NAME,
    logger: guard.logger,
    extra: { max: 1, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS },
  });

  await dataSource.initialize();

  return dataSource;
};

/** Huellas de los identificadores del servidor: comparables, no reveladores. */
export const describeIdentity = (identity: ServerIdentity): string =>
  [
    identity.systemIdentifier
      ? `system #${fingerprint(identity.systemIdentifier)}`
      : 'system id not readable',
    `database #${fingerprint(`${identity.systemIdentifier}/${identity.databaseOid}`)}`,
    ...(identity.neonTimeline
      ? [`Neon branch #${fingerprint(identity.neonTimeline)}`]
      : []),
  ].join(', ');

const summarizePlan = (plan: readonly PlannedStatement[]): string[] => {
  const of = (kind: PlannedStatement['kind']) =>
    plan.filter((statement) => statement.kind === kind);
  const indexes = of('index');
  const tables = of('table');

  return [
    `${plan.length} statements, in one transaction:`,
    `  extension     ${of('extension').length === 0 ? 'none (uuid-ossp is already installed)' : 'uuid-ossp'}`,
    `  tables        ${tables.length}: ${tables.map(({ object }) => object).join(', ')} (each with its primary key, unique and check constraints)`,
    `  indexes       ${indexes.length} (${indexes.filter(({ unique }) => unique).length} unique, ${indexes.filter(({ partial }) => partial).length} partial)`,
    `  foreign keys  ${of('foreign-key').length}`,
    '  nothing else  no DROP, no change to existing objects, no TRUNCATE, no INSERT/UPDATE/DELETE, no users, no data',
  ];
};

const describeState = (state: TargetState): string[] => {
  const list = (items: readonly string[]) =>
    items.length === 0 ? 'none' : items.join(', ');

  // Tablas y vistas por su nombre; indices, secuencias... solo cuantos hay.
  const kinds = [...new Set(state.relations.map(({ kind }) => kind))];
  const relations = kinds.map((kind) => {
    const names = state.relations
      .filter((relation) => relation.kind === kind)
      .map(({ name }) => name);
    const counted = `${names.length} ${kind}${names.length === 1 ? '' : kind.endsWith('x') ? 'es' : 's'}`;

    return /table|view/.test(kind)
      ? `${counted} (${names.join(', ')})`
      : counted;
  });

  return [
    `  Objects in the schema:  ${relations.length === 0 ? 'none' : relations.join('; ')}`,
    `  Types:                  ${list(state.types)}`,
    `  Functions:              ${list(state.routines)}`,
    `  App tables elsewhere:   ${list(state.applicationTablesElsewhere)}`,
    `  uuid-ossp:              ${!state.uuidExtension.available ? 'NOT available' : state.uuidExtension.installedVersion ? `installed (${state.uuidExtension.installedVersion}) in ${state.uuidExtension.schema}` : 'available, not installed'}`,
    `  Other connections:      ${state.sessions.idle} idle, ${state.sessions.busy} busy, ${state.sessions.hidden} of other roles`,
    `  Bootstrap lock:         ${state.bootstrapLockHeld ? 'HELD by another process' : 'free'}`,
    `  Event triggers:         ${state.eventTriggers}${state.eventTriggers > 0 ? ' (they run on every CREATE: review them)' : ''}`,
  ];
};

const describeVerification = (report: VerificationReport): string[] => [
  'Verification (read only):',
  `  Tables:              ${report.tables}`,
  `  Columns:             ${report.columns}, nullability and uuid defaults as the entities declare`,
  `  Primary keys:        ${report.primaryKeys}`,
  `  Indexes:             ${report.indexes} (${report.uniqueIndexes} unique, ${report.partialIndexes} partial, conditions checked)`,
  `  Unique constraints:  ${report.uniqueConstraints}`,
  `  Check constraints:   ${report.checks}`,
  `  Foreign keys:        ${report.foreignKeys}, referenced table and ON DELETE checked`,
  `  Enum types:          ${report.enumTypes} (statuses are text columns)`,
  `  uuid-ossp:           ${report.uuidExtension ?? 'NOT installed'}`,
  `  Rows:                ${Object.entries(report.rows)
    .map(([table, count]) => `${table} ${count}`)
    .join(', ')}`,
  `  Pending (TypeORM):   ${report.pending.length} statement(s)`,
  ...report.pending.map((sql) => `    ${sql}`),
  ...report.problems.map((problem) => `  PROBLEM: ${problem}`),
  report.problems.length === 0
    ? 'Result: the schema matches the entities and holds no data.'
    : `Result: ${report.problems.length} problem(s).`,
];

/**
 * `npm run db:bootstrap:production`.
 *
 * Nunca lanza: devuelve el codigo de salida. Todo lo que imprime pasa por el
 * redactor, que oculta las dos URL, sus usuarios, contrasenas y hosts.
 */
export const runSchemaBootstrap = async (
  argv: readonly string[],
  options: SchemaBootstrapOptions,
): Promise<number> => {
  let redact = (text: string): string => text;
  const print = (line = '') => options.out(redact(line));
  let dataSource: DataSource | null = null;

  try {
    const args = parseArguments(argv, options.repoRoot);

    // Antes de leer ningun fichero ni conectar: sin token no hay ejecucion.
    if (args.mode === 'execute' && !args.confirm)
      throw new SchemaBootstrapError(
        '--execute needs --confirm <token>. Run --check, review what it prints, and pass the token it gives.',
      );

    assertNoAmbientConnection(options.env);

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

    const tables = assertEntities(SCHEMA_BOOTSTRAP_ENTITIES);

    print(
      `Production schema bootstrap: ${args.mode === 'check' ? 'inspection (--check), changes nothing' : args.mode === 'verify' ? 'verification (--verify), changes nothing' : 'creation (--execute)'}`,
    );
    print(`Production file:    ${productionFile.path}`);
    print(`Development file:   ${developmentFile.path}`);
    print(
      '  The connection is read from these files only; the process environment is not used or changed.',
    );
    print();

    const referenceIdentity = await readReferenceIdentity(reference);

    const guard = createStatementGuard(options.onStatement);
    dataSource = await openTarget(target, guard);

    const { transport, identity, state } = await inspectTarget(
      dataSource,
      tables,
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

    const entityTables = dataSource.entityMetadatas.map(
      ({ name, tableName }) => `${name} -> ${tableName}`,
    );

    if (entityTables.length !== SCHEMA_BOOTSTRAP_ENTITIES.length)
      throw new SchemaBootstrapError(
        `TypeORM built ${entityTables.length} entities out of ${SCHEMA_BOOTSTRAP_ENTITIES.length}.`,
      );

    print(`Entities (${entityTables.length}):   ${entityTables.join(', ')}`);
    print();

    if (identity.schema === null || state === null)
      throw new SchemaBootstrapError(
        'The search_path of this connection resolves to no schema.',
      );

    if (args.mode === 'verify') {
      const report = await verifySchema(dataSource, identity.schema);

      describeVerification(report).forEach((line) => print(line));

      return report.problems.length === 0 ? EXIT_OK : EXIT_VERIFICATION_FAILED;
    }

    print('State of the database:');
    describeState(state).forEach((line) => print(line));

    if (!isSchemaEmpty(state)) {
      const complete = tables.every((table) =>
        state.relations.some(
          ({ name, kind }) => name === table && kind === 'table',
        ),
      );

      print();
      print(
        complete
          ? 'The schema already exists: there is nothing to initialize, and nothing was changed. --verify compares it with the entities.'
          : 'The database is not empty, so it is not initialized: nothing was changed. This command only creates a schema in an empty database.',
      );

      return EXIT_NOT_EMPTY;
    }

    const blockers = findBlockers(identity, state);

    if (blockers.length > 0) {
      print();
      blockers.forEach((blocker) => print(`BLOCKED: ${blocker}`));
      print('Nothing was changed.');

      return EXIT_REFUSED;
    }

    const plan = await planSchema(dataSource, state, tables);
    const token = confirmationToken(target, identity, plan);

    print();
    summarizePlan(plan).forEach((line) => print(line));
    print();
    print('SQL:');
    plan.forEach(({ sql }, index) => print(`  ${index + 1}. ${sql.trim()};`));
    print();

    if (args.mode === 'check') {
      print(
        'Ready: the database is empty and every check passed. Nothing was changed.',
      );
      print('After reviewing the above, the creation is:');
      print(`  ${SCHEMA_BOOTSTRAP_COMMAND} --execute --confirm ${token}`);

      return EXIT_OK;
    }

    if (args.confirm !== token)
      throw new SchemaBootstrapError(
        'The confirmation does not match this database and this plan: it was printed for another database, or something changed since --check. Nothing was changed; run --check again.',
      );

    print(`Applying ${plan.length} statements in one transaction...`);

    try {
      await applyPlan(dataSource, guard, plan, identity.schema, tables);
    } catch (error) {
      print(
        'Not committed: PostgreSQL discards the whole transaction, so nothing was created. If the connection dropped during COMMIT itself, --check tells whether the schema exists.',
      );
      throw error;
    }

    print('Committed.');
    print();

    const report = await verifySchema(dataSource, identity.schema);

    describeVerification(report).forEach((line) => print(line));

    return report.problems.length === 0 ? EXIT_OK : EXIT_VERIFICATION_FAILED;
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
