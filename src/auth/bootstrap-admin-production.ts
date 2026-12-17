import { createHash } from 'crypto';
import { join } from 'path';
import { DataSource, Logger as TypeOrmLogger } from 'typeorm';
import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import {
  PromptCancelledError,
  TerminalPrompt,
} from '../common/terminal-prompt';
import { buildTypeOrmOptions } from '../config/database.config';
import {
  describeIdentity,
  readReferenceIdentity,
} from '../database/schema-bootstrap/schema-bootstrap.cli';
import {
  compareIdentities,
  IDENTITY_SQL,
  ServerIdentity,
} from '../database/schema-bootstrap/schema-bootstrap.database';
import {
  assertNoAmbientConnection,
  assertTransport,
  connectionSecrets,
  createRedactor,
  DatabaseTarget,
  describeTransport,
  describeTransportForHumans,
  loadEnvFile,
  parseDatabaseTarget,
  readDatabaseUrl,
  sameDatabaseOffline,
  Transport,
} from '../database/schema-bootstrap/schema-bootstrap.target';
import {
  BootstrapAdminCredentials,
  bootstrapAdmin,
  validateBootstrapAdminCredentials,
} from './bootstrap-admin';
import { PASSWORD_MAX_LENGTH } from './dto/password.rules';
import { User } from './entities/user.entity';
import { ValidRoles } from './interfaces/valid-roles';

/**
 * `npm run bootstrap:admin:production`: el primer administrador de la base de
 * PRODUCCION.
 *
 * `npm run bootstrap:admin` sigue siendo el de desarrollo, y por eso carga el
 * `.env` y lee la contrasena del entorno. Este no:
 *
 * - la conexion sale SOLO de `.env.production` (o de `--env-file`); nada del
 *   proceso cuenta, y si el proceso tiene `DATABASE_URL` o `PG*`, se detiene;
 * - demuestra que no es la base de desarrollo (por URL y por la identidad del
 *   propio servidor), y que la conexion va cifrada con el certificado validado;
 * - primero `--check`, que no cambia nada y da un token; despues `--execute
 *   --confirm <token>`, que repite todo y solo sigue si nada cambio;
 * - pregunta el email, el nombre y la contrasena en el terminal, la contrasena
 *   dos veces y sin mostrarla. Nunca la lee de un argumento, del entorno, de un
 *   fichero ni de una tuberia;
 * - en produccion exige 10 caracteres, ademas de las reglas de `CreateUserDto`;
 * - crea la cuenta con `bootstrapAdmin` (la misma logica que el de desarrollo)
 *   en UNA transaccion, bajo un cerrojo, y vuelve a comprobar que sigue sin
 *   haber ningun administrador.
 *
 * Guia: docs/PRODUCTION_ENVIRONMENT.md.
 */

export const ADMIN_BOOTSTRAP_COMMAND = 'npm run bootstrap:admin:production --';

/** `application_name` de sus conexiones: se reconocen en `pg_stat_activity`. */
export const ADMIN_BOOTSTRAP_APPLICATION_NAME = 'rc-admin-bootstrap';

/**
 * Cerrojo consultivo de TRANSACCION ('RCAB', 1): dos ejecuciones a la vez no
 * crean dos administradores. De transaccion, porque el pooler de Neon no
 * conserva los de sesion.
 */
export const ADMIN_BOOTSTRAP_LOCK: readonly [number, number] = [0x52434142, 1];

/**
 * Minimo en produccion (10 a 50 caracteres; el maximo es el de `CreateUserDto`).
 * `POST /auth/register` sigue admitiendo 6, y `POST /auth/login` acepta
 * cualquier contrasena de 6 a 50 con las mismas reglas de formato.
 */
export const PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH = 10;

export const EXIT_ADMIN_OK = 0;
/** Una comprobacion fallo o algo no se pudo hacer: no se creo nada. */
export const EXIT_ADMIN_REFUSED = 1;
/** Ya hay un administrador: no hay nada que crear. */
export const EXIT_ADMIN_EXISTS = 3;

export class AdminBootstrapError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT_ADMIN_REFUSED,
  ) {
    super(message);
    this.name = 'AdminBootstrapError';
  }
}

export const ADMIN_BOOTSTRAP_USAGE = `Usage:
  ${ADMIN_BOOTSTRAP_COMMAND} --check                     inspect production and print a confirmation token (changes nothing)
  ${ADMIN_BOOTSTRAP_COMMAND} --execute --confirm <token> repeat every check, ask for the administrator and create it

Options:
  --env-file <path>       production file (default: .env.production in the repository)
  --dev-env-file <path>   development file, to prove production is another database (default: .env)

Details: docs/PRODUCTION_ENVIRONMENT.md`;

export type AdminBootstrapMode = 'check' | 'execute';

export interface AdminBootstrapArguments {
  readonly mode: AdminBootstrapMode;
  readonly confirm: string | null;
  readonly envFile: string;
  readonly devEnvFile: string;
}

export const parseAdminBootstrapArguments = (
  argv: readonly string[],
  repoRoot: string,
): AdminBootstrapArguments => {
  const modes: AdminBootstrapMode[] = [];
  let confirm: string | null = null;
  let envFile = join(repoRoot, '.env.production');
  let devEnvFile = join(repoRoot, '.env');

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === '--check' || argument === '--execute') {
      modes.push(argument === '--check' ? 'check' : 'execute');
      continue;
    }

    if (['--confirm', '--env-file', '--dev-env-file'].includes(argument)) {
      const value = argv[index + 1];

      if (value === undefined || value.startsWith('--'))
        throw new AdminBootstrapError(
          `${argument} needs a value.\n\n${ADMIN_BOOTSTRAP_USAGE}`,
        );

      index += 1;

      if (argument === '--confirm') confirm = value;
      else if (argument === '--env-file') envFile = value;
      else devEnvFile = value;
      continue;
    }

    // Ni la contrasena ni el email se aceptan como argumento: quedarian en el
    // historial del terminal y en la lista de procesos.
    throw new AdminBootstrapError(
      `Unknown argument: ${argument.startsWith('--') ? argument : '(a value without an option)'}\n\n${ADMIN_BOOTSTRAP_USAGE}`,
    );
  }

  if (modes.length !== 1)
    throw new AdminBootstrapError(
      `Give exactly one of --check or --execute.\n\n${ADMIN_BOOTSTRAP_USAGE}`,
    );

  const [mode] = modes;

  if (confirm !== null && mode !== 'execute')
    throw new AdminBootstrapError('--confirm only goes with --execute.');

  return { mode, confirm, envFile, devEnvFile };
};

/**
 * Las reglas de `CreateUserDto` (via `validateBootstrapAdminCredentials`), dos
 * entradas iguales y, en produccion, 10 caracteres como minimo. Ningun mensaje
 * lleva un valor.
 */
export const validateProductionAdminCredentials = (
  raw: BootstrapAdminCredentials,
  repeatedPassword: string,
): BootstrapAdminCredentials => {
  if (raw.password !== repeatedPassword)
    throw new AdminBootstrapError('The two passwords are different.');

  if (raw.password.length < PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH)
    throw new AdminBootstrapError(
      `The password has fewer than ${PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH} characters, the minimum in production.`,
    );

  try {
    return validateBootstrapAdminCredentials(raw);
  } catch (error) {
    throw new AdminBootstrapError((error as Error).message);
  }
};

/** Lo que se sabe de la tabla de usuarios, sin leer ninguna cuenta. */
export interface UsersState {
  readonly table: string;
  readonly exists: boolean;
  /** Columnas que la entidad usa y la tabla no tiene. */
  readonly missingColumns: readonly string[];
  readonly canInsert: boolean;
  readonly users: number;
  readonly administrators: number;
}

/**
 * Lo que el usuario confirma: ESTA base (por su identidad) en ESTE estado. Si
 * entre `--check` y `--execute` aparece o desaparece una cuenta, o la URL lleva
 * a otra base, el token deja de valer.
 */
export const adminConfirmationToken = (
  target: DatabaseTarget,
  identity: ServerIdentity,
  state: UsersState,
): string => {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        purpose: 'admin-bootstrap',
        target: target.fingerprint,
        database: identity.database,
        databaseOid: identity.databaseOid,
        systemIdentifier: identity.systemIdentifier,
        neonTimeline: identity.neonTimeline,
        schema: identity.schema,
        users: state.users,
        administrators: state.administrators,
      }),
    )
    .digest('hex')
    .slice(0, 12);

  return `${identity.database.replace(/[^A-Za-z0-9_-]/g, '_')}-admin-${digest}`;
};

const COLUMNS_SQL = `
SELECT a.attname AS "column"
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema()
  AND c.relname = $1
  AND c.relkind IN ('r', 'p')
  AND a.attnum > 0
  AND NOT a.attisdropped`;

/** El cliente de `pg` detras de un QueryRunner de TypeORM. */
interface PgClientLike {
  connection?: { stream?: unknown };
}

/** Identidad y estado en una transaccion READ ONLY. */
const inspectTarget = async (
  dataSource: DataSource,
): Promise<{
  transport: Transport;
  identity: ServerIdentity;
  state: UsersState;
}> => {
  const metadata = dataSource.getMetadata(User);
  const table = metadata.tableName;
  const runner = dataSource.createQueryRunner();

  try {
    const client = (await runner.connect()) as PgClientLike;
    const transport = describeTransport(client.connection?.stream);

    await runner.query('START TRANSACTION READ ONLY');

    try {
      const [identity] = (await runner.query(IDENTITY_SQL)) as ServerIdentity[];
      const present = (
        (await runner.query(COLUMNS_SQL, [table])) as { column: string }[]
      ).map(({ column }) => column);
      const missingColumns = metadata.columns
        .map(({ databaseName }) => databaseName)
        .filter((column) => !present.includes(column));
      const exists = present.length > 0;
      let counts = { users: 0, administrators: 0, canInsert: false };

      if (exists && missingColumns.length === 0)
        [counts] = (await runner.query(
          `SELECT count(*)::int AS "users",
                  count(*) FILTER (WHERE $1 = ANY("roles"))::int AS "administrators",
                  has_table_privilege(quote_ident(current_schema()) || '.' || quote_ident($2), 'INSERT') AS "canInsert"
             FROM ${runner.connection.driver.escape(table)}`,
          [ValidRoles.admin, table],
        )) as (typeof counts)[];

      await runner.query('COMMIT');

      return {
        transport,
        identity,
        state: { table, exists, missingColumns, ...counts },
      };
    } catch (error) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await runner.release();
  }
};

const CONNECTION_TIMEOUT_MS = 20_000;

/** Cada sentencia que sale hacia produccion, sin sus parametros (pruebas). */
const statementLogger = (observe?: (sql: string) => void): TypeOrmLogger => ({
  logQuery: (query: string) => observe?.(query),
  logQueryError: () => undefined,
  logQuerySlow: () => undefined,
  logSchemaBuild: () => undefined,
  logMigration: () => undefined,
  log: () => undefined,
});

/**
 * Las opciones con las que arranca el backend en produccion (TLS validado, sin
 * `synchronize`, sin extensiones), solo con la entidad `User` y una conexion.
 */
const openTarget = async (
  target: DatabaseTarget,
  observe?: (sql: string) => void,
): Promise<DataSource> => {
  const production = buildTypeOrmOptions({
    DATABASE_URL: target.url,
    NODE_ENV: 'production',
  }) as PostgresConnectionOptions;

  const dataSource = new DataSource({
    ...production,
    entities: [User],
    synchronize: false,
    migrationsRun: false,
    dropSchema: false,
    installExtensions: false,
    applicationName: ADMIN_BOOTSTRAP_APPLICATION_NAME,
    logger: statementLogger(observe),
    extra: { max: 1, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS },
  });

  await dataSource.initialize();

  return dataSource;
};

/**
 * La unica escritura: en UNA transaccion, bajo el cerrojo, con el mismo numero de
 * cuentas que vio `--check`, y con `bootstrapAdmin`, que vuelve a comprobar que no
 * hay ningun administrador y que el email no existe.
 */
const createAdministrator = (
  dataSource: DataSource,
  credentials: BootstrapAdminCredentials,
  expectedUsers: number,
): Promise<void> =>
  dataSource.transaction(async (manager) => {
    await manager.query("SET LOCAL lock_timeout = '10s'");
    await manager.query("SET LOCAL statement_timeout = '30s'");
    await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [
      ...ADMIN_BOOTSTRAP_LOCK,
    ]);

    const repository = manager.getRepository(User);
    const users = await repository.count();

    if (users !== expectedUsers)
      throw new AdminBootstrapError(
        `The users table has ${users} account(s) now, not ${expectedUsers} as during the checks. Run --check again.`,
      );

    const result = await bootstrapAdmin(repository, credentials);

    if (result.status === 'admin-already-exists')
      throw new AdminBootstrapError(
        'An administrator appeared after the checks.',
        EXIT_ADMIN_EXISTS,
      );

    if (result.status === 'email-belongs-to-non-admin')
      throw new AdminBootstrapError(
        'That email already belongs to an account that is not an administrator. This command never changes the roles of an existing account: use another email.',
      );
  });

const askCredentials = async (
  prompt: TerminalPrompt,
  print: (line?: string) => void,
): Promise<BootstrapAdminCredentials> => {
  print(
    'The administrator. Nothing is written until the four answers are valid; Ctrl+C cancels.',
  );

  const email = await prompt.ask('  Email: ');
  const fullName = await prompt.ask('  Full name: ');
  const password = await prompt.askSecret(
    `  Password (not shown; ${PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters, upper and lower case, and a number or a symbol): `,
  );
  const repeated = await prompt.askSecret('  Password again: ');

  return validateProductionAdminCredentials(
    { email, fullName, password },
    repeated,
  );
};

/** Mensaje de un error, sin la pila ni el objeto (pueden llevar la conexion). */
const describeError = (error: unknown): string => {
  if (error instanceof PromptCancelledError)
    return `${error.message} Nothing was created.`;

  if (error instanceof AdminBootstrapError) return error.message;

  if (error instanceof Error) {
    const { code } = error as { code?: unknown };

    return typeof code === 'string'
      ? `${error.message} (PostgreSQL/driver code ${code})`
      : error.message;
  }

  return String(error);
};

export interface ProductionAdminBootstrapOptions {
  /** Raiz del repositorio: los ficheros por defecto se buscan ahi, no en el cwd. */
  readonly repoRoot: string;
  /** Entorno del proceso, solo para detectar variables que cambiarian la conexion. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** `null`: la entrada no es un terminal interactivo. */
  readonly prompt: TerminalPrompt | null;
  /** Cada sentencia enviada a produccion (pruebas). */
  readonly onStatement?: (sql: string) => void;
}

/**
 * Nunca lanza: devuelve el codigo de salida. Todo lo que imprime pasa por el
 * redactor, que oculta las dos URL, sus usuarios, contrasenas y hosts, y la
 * contrasena del administrador en cuanto se ha escrito.
 */
export const runProductionAdminBootstrap = async (
  argv: readonly string[],
  options: ProductionAdminBootstrapOptions,
): Promise<number> => {
  let redact = (text: string): string => text;
  const print = (line = '') => options.out(redact(line));
  let dataSource: DataSource | null = null;

  try {
    const args = parseAdminBootstrapArguments(argv, options.repoRoot);

    // Antes de leer ningun fichero ni conectar.
    if (args.mode === 'execute' && !args.confirm)
      throw new AdminBootstrapError(
        '--execute needs --confirm <token>. Run --check, review what it prints, and pass the token it gives.',
      );

    if (args.mode === 'execute' && options.prompt === null)
      throw new AdminBootstrapError(
        '--execute asks for the administrator in this terminal, and the input is not an interactive terminal. The password is never read from a pipe, a file, an argument or the environment.',
      );

    assertNoAmbientConnection(options.env);

    const productionFile = loadEnvFile(args.envFile, 'production');
    const developmentFile = loadEnvFile(args.devEnvFile, 'development');
    const productionUrl = readDatabaseUrl(productionFile, 'production');
    const developmentUrl = readDatabaseUrl(developmentFile, 'development');
    const secrets = [
      ...connectionSecrets(productionUrl),
      ...connectionSecrets(developmentUrl),
    ];

    redact = createRedactor(secrets);

    const target = parseDatabaseTarget(productionUrl, 'production');
    const reference = parseDatabaseTarget(developmentUrl, 'development');

    if (sameDatabaseOffline(target, reference))
      throw new AdminBootstrapError(
        'The production and development files point to the same database. Nothing was done.',
      );

    print(
      `Production administrator bootstrap: ${args.mode === 'check' ? 'inspection (--check), changes nothing' : 'creation (--execute)'}`,
    );
    print(`Production file:    ${productionFile.path}`);
    print(`Development file:   ${developmentFile.path}`);
    print(
      '  The connection is read from these files only; the process environment is not used or changed.',
    );
    print();

    const referenceIdentity = await readReferenceIdentity(
      reference,
      ADMIN_BOOTSTRAP_APPLICATION_NAME,
    );

    dataSource = await openTarget(target, options.onStatement);

    const { transport, identity, state } = await inspectTarget(dataSource);

    assertTransport(target, transport, 'production');

    if (identity.database !== target.database)
      throw new AdminBootstrapError(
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
      throw new AdminBootstrapError(
        'The production file reaches the same database as the development file (same server identity and database). Nothing was done.',
      );

    if (comparison === 'unknown')
      throw new AdminBootstrapError(
        'The server does not expose an identity to prove that production is not the development database. Nothing was done.',
      );

    if (identity.schema === null)
      throw new AdminBootstrapError(
        'The search_path of this connection resolves to no schema.',
      );

    if (identity.inRecovery)
      throw new AdminBootstrapError(
        'The server is a read-only replica: the administrator cannot be created there.',
      );

    if (!state.exists)
      throw new AdminBootstrapError(
        `There is no "${state.table}" table in "${identity.schema}": the production schema has not been created. That is npm run db:bootstrap:production (docs/PRODUCTION_DATABASE_BOOTSTRAP.md); never a development backend against this database.`,
      );

    if (state.missingColumns.length > 0)
      throw new AdminBootstrapError(
        `The "${state.table}" table lacks ${state.missingColumns.join(', ')}: the schema is not the one of this code. npm run db:bootstrap:production -- --verify shows the differences.`,
      );

    if (!state.canInsert)
      throw new AdminBootstrapError(
        `The role of the production file cannot INSERT into "${state.table}".`,
      );

    print(
      `  Accounts:          ${state.users} user(s), ${state.administrators} administrator(s)`,
    );
    print();

    if (state.administrators > 0) {
      print(
        'There is already an administrator: there is nothing to bootstrap, and nothing was changed. From now on, accounts are created by an administrator from the console (POST /auth/register).',
      );

      return EXIT_ADMIN_EXISTS;
    }

    const token = adminConfirmationToken(target, identity, state);

    if (args.mode === 'check') {
      print(
        'Ready: there is no administrator and every check passed. Nothing was changed.',
      );
      print('After reviewing the above, the creation is:');
      print(`  ${ADMIN_BOOTSTRAP_COMMAND} --execute --confirm ${token}`);
      print(
        'It asks for the email, the full name and the password (twice, without showing it).',
      );

      return EXIT_ADMIN_OK;
    }

    if (args.confirm !== token)
      throw new AdminBootstrapError(
        'The confirmation does not match this database and this state: it was printed for another database, or an account appeared or disappeared since --check. Nothing was changed; run --check again.',
      );

    const credentials = await askCredentials(options.prompt!, print);

    // A partir de aqui, tampoco la contrasena puede salir en ningun mensaje.
    redact = createRedactor([...secrets, credentials.password]);

    print();
    print(
      `Creating ${credentials.email} with the role ${ValidRoles.admin}, in one transaction...`,
    );

    try {
      await createAdministrator(dataSource, credentials, state.users);
    } catch (error) {
      print(
        'Not committed: PostgreSQL discarded the transaction, so nothing was created.',
      );
      throw error;
    }

    print('Committed.');

    // Comprobacion de solo lectura. De la contrasena solo se pregunta si lo
    // guardado tiene forma de hash bcrypt: nunca se lee el hash.
    const [after] = await dataSource.query<
      { administrators: number; created: boolean | null }[]
    >(
      `SELECT count(*) FILTER (WHERE $1 = ANY("roles"))::int AS "administrators",
              bool_or("email" = $2 AND "isActive" AND "roles" = ARRAY[$1]::text[] AND "password" ~ $3) AS "created"
         FROM ${dataSource.driver.escape(state.table)}`,
      [ValidRoles.admin, credentials.email, '^\\$2[aby]\\$'],
    );

    print(
      `Verification: ${after.administrators} administrator(s); ${credentials.email} ${after.created ? 'is active, has only the role admin and its password is stored as a bcrypt hash' : 'DOES NOT look as expected'}.`,
    );

    if (after.administrators !== 1 || !after.created) return EXIT_ADMIN_REFUSED;

    print(
      'Done. The password is not stored anywhere else: keep it in the password manager.',
    );

    return EXIT_ADMIN_OK;
  } catch (error) {
    options.err(redact(`Stopped: ${describeError(error)}`));

    return error instanceof AdminBootstrapError
      ? error.exitCode
      : EXIT_ADMIN_REFUSED;
  } finally {
    // Siempre, tambien tras un error: ninguna conexion queda abierta.
    if (dataSource?.isInitialized)
      await dataSource.destroy().catch(() => undefined);
  }
};
