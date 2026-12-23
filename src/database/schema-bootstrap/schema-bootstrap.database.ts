import { createHash } from 'crypto';
import { DataSource, Logger as TypeOrmLogger, QueryRunner } from 'typeorm';
import {
  DatabaseTarget,
  EXIT_NOT_EMPTY,
  SchemaBootstrapError,
  Transport,
  describeTransport,
} from './schema-bootstrap.target';

/** `application_name` de las conexiones del comando: se reconocen en `pg_stat_activity`. */
export const SCHEMA_BOOTSTRAP_APPLICATION_NAME = 'rc-schema-bootstrap';

/**
 * Cerrojo consultivo de transaccion que excluye dos inicializaciones a la vez
 * sobre la misma base: ('RCSB', 1). Es de TRANSACCION y no de sesion porque el
 * pooler de Neon (PgBouncer en modo transaccion) no conserva los de sesion.
 */
export const SCHEMA_BOOTSTRAP_LOCK: readonly [number, number] = [0x52435342, 1];

/**
 * Lo que hace TypeORM al arrancar con `installExtensions`, la misma sentencia:
 * `@PrimaryGeneratedColumn('uuid')` crea columnas con `DEFAULT uuid_generate_v4()`.
 * En produccion el backend no la ejecuta (`installExtensions: false`).
 */
export const UUID_EXTENSION_STATEMENT =
  'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"';

export type Row = Record<string, unknown>;
export type QueryFn = <T = Row>(
  sql: string,
  parameters?: unknown[],
) => Promise<T[]>;

export const queryOn =
  (runner: QueryRunner): QueryFn =>
  async <T = Row>(sql: string, parameters?: unknown[]) =>
    (await runner.query(sql, parameters)) as T[];

// ---------------------------------------------------------------------------
// Guardia de sentencias
// ---------------------------------------------------------------------------

const READ_STATEMENT = /^\s*(SELECT|SHOW)\b/i;

const CONTROL_STATEMENT =
  /^(START TRANSACTION|START TRANSACTION READ ONLY|COMMIT|ROLLBACK|SET LOCAL (lock_timeout|statement_timeout|idle_in_transaction_session_timeout) = '\d+s')$/;

export interface StatementGuard {
  /** Logger de TypeORM: lo llama `query()` ANTES de enviar cada sentencia. */
  readonly logger: TypeOrmLogger;
  /** Admite exactamente estas sentencias, y solo hasta `revoke()`. */
  authorize(statements: readonly string[]): void;
  revoke(): void;
}

/**
 * Lo unico que puede salir hacia la base: lecturas, el control de la
 * transaccion y, solo mientras se aplica, las sentencias del plan revisado. Una
 * sentencia distinta (de TypeORM o de un cambio futuro de este codigo) lanza
 * antes de enviarse, porque TypeORM llama al logger antes de ejecutar.
 *
 * `observe` recibe cada sentencia que si sale.
 */
export const createStatementGuard = (
  observe?: (sql: string) => void,
): StatementGuard => {
  let authorized = new Set<string>();

  return {
    logger: {
      logQuery: (query: string) => {
        if (
          !READ_STATEMENT.test(query) &&
          !CONTROL_STATEMENT.test(query.trim()) &&
          !authorized.has(query)
        )
          throw new SchemaBootstrapError(
            `Refused to send a statement that is not in the reviewed plan: ${query.replace(/\s+/g, ' ').slice(0, 80)}`,
          );

        observe?.(query);
      },
      logQueryError: () => undefined,
      logQuerySlow: () => undefined,
      logSchemaBuild: () => undefined,
      logMigration: () => undefined,
      log: () => undefined,
    },
    authorize: (statements) => {
      authorized = new Set(statements);
    },
    revoke: () => {
      authorized = new Set();
    },
  };
};

// ---------------------------------------------------------------------------
// Identidad del servidor
// ---------------------------------------------------------------------------

/** Identificadores NO secretos de la base a la que se esta conectado. */
export interface ServerIdentity {
  readonly database: string;
  readonly databaseOid: string;
  /** `current_schema()`: donde crearia las tablas el backend. */
  readonly schema: string | null;
  readonly serverVersion: string;
  readonly inRecovery: boolean;
  readonly canCreate: boolean;
  /** `pg_control_system()`: distinto en cada instalacion (y en cada proyecto de Neon). */
  readonly systemIdentifier: string | null;
  /** Rama de Neon, si el servidor la expone. */
  readonly neonTimeline: string | null;
}

export const IDENTITY_SQL = `
SELECT current_database() AS "database",
       d.oid::text AS "databaseOid",
       current_schema() AS "schema",
       current_setting('server_version') AS "serverVersion",
       pg_is_in_recovery() AS "inRecovery",
       COALESCE(has_schema_privilege(current_schema(), 'CREATE'), false) AS "canCreate",
       CASE WHEN has_function_privilege('pg_control_system()', 'EXECUTE')
            THEN (SELECT system_identifier::text FROM pg_control_system()) END AS "systemIdentifier",
       (SELECT setting FROM pg_settings WHERE name = 'neon.timeline_id') AS "neonTimeline"
FROM pg_database d
WHERE d.datname = current_database()`;

export type IdentityComparison =
  | 'same-database'
  | 'same-server-other-database'
  | 'different'
  | 'unknown';

/**
 * Si dos conexiones llegan a la misma base, segun el propio servidor.
 *
 * Dos URL distintas pueden llevar al mismo sitio (un alias, el pooler, otro
 * puerto); el identificador de sistema y el OID de la base no.
 */
export const compareIdentities = (
  target: ServerIdentity,
  reference: ServerIdentity,
): IdentityComparison => {
  if (
    target.neonTimeline &&
    reference.neonTimeline &&
    target.neonTimeline !== reference.neonTimeline
  )
    return 'different';

  if (target.systemIdentifier && reference.systemIdentifier) {
    if (target.systemIdentifier !== reference.systemIdentifier)
      return 'different';

    return target.databaseOid === reference.databaseOid
      ? 'same-database'
      : 'same-server-other-database';
  }

  if (target.neonTimeline && reference.neonTimeline)
    return target.database === reference.database
      ? 'same-database'
      : 'same-server-other-database';

  return 'unknown';
};

// ---------------------------------------------------------------------------
// Estado de la base
// ---------------------------------------------------------------------------

export interface SessionCounts {
  /** Conexiones abiertas sin hacer nada (las del pooler, por ejemplo). */
  readonly idle: number;
  /** Ejecutando algo o dentro de una transaccion. */
  readonly busy: number;
  /** De otro rol, sin permiso para ver su estado. */
  readonly hidden: number;
}

export interface TargetState {
  /** Tablas, vistas, secuencias, indices... del esquema, salvo los de extensiones. */
  readonly relations: readonly { name: string; kind: string }[];
  readonly types: readonly string[];
  readonly routines: readonly string[];
  /** Tablas con el nombre de las de la aplicacion en OTRO esquema. */
  readonly applicationTablesElsewhere: readonly string[];
  readonly uuidExtension: {
    readonly available: boolean;
    readonly installedVersion: string | null;
    readonly schema: string | null;
  };
  readonly sessions: SessionCounts;
  readonly bootstrapLockHeld: boolean;
  readonly eventTriggers: number;
}

const RELATION_KINDS: Record<string, string> = {
  r: 'table',
  p: 'partitioned table',
  v: 'view',
  m: 'materialized view',
  S: 'sequence',
  f: 'foreign table',
  i: 'index',
  I: 'partitioned index',
  c: 'composite type',
};

/** No pertenece a una extension (`deptype = 'e'`). */
const NOT_FROM_EXTENSION = (catalog: string, alias: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${alias}.oid AND dep.deptype = 'e')`;

/**
 * Todo lo que haria dudar de que la base este vacia y libre, en una sola pasada
 * de lecturas. No modifica nada.
 */
export const inspectState = async (
  query: QueryFn,
  schema: string,
  applicationTables: readonly string[],
): Promise<TargetState> => {
  const relations = await query<{ name: string; kind: string }>(
    `SELECT c.relname AS name, c.relkind::text AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND ${NOT_FROM_EXTENSION('pg_class', 'c')}
      ORDER BY c.relname`,
    [schema],
  );

  const types = await query<{ name: string }>(
    `SELECT t.typname AS name
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typtype IN ('e', 'd', 'r', 'm')
        AND ${NOT_FROM_EXTENSION('pg_type', 't')}
      ORDER BY t.typname`,
    [schema],
  );

  const routines = await query<{ name: string }>(
    `SELECT p.proname AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND ${NOT_FROM_EXTENSION('pg_proc', 'p')}
      ORDER BY p.proname`,
    [schema],
  );

  const elsewhere = await query<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = ANY($1) AND n.nspname <> $2
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      ORDER BY 1`,
    [[...applicationTables], schema],
  );

  const [extension] = await query<{
    installedVersion: string | null;
    schema: string | null;
  }>(
    `SELECT a.installed_version AS "installedVersion",
            (SELECT e.extnamespace::regnamespace::text FROM pg_extension e WHERE e.extname = a.name) AS "schema"
       FROM pg_available_extensions a
      WHERE a.name = 'uuid-ossp'`,
  );

  // De la sesion de OTRO rol, PostgreSQL solo muestra la base y el usuario:
  // `state` y `backend_type` llegan NULL. Se cuentan como ocultas, no se
  // descartan. Los procesos del servidor (autovacuum...) no tienen usuario.
  const sessions = await query<{ state: string; count: number }>(
    `SELECT CASE WHEN a.state IS NULL THEN 'hidden'
                 WHEN a.state = 'idle' THEN 'idle'
                 ELSE 'busy' END AS state,
            count(*)::int AS count
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.pid <> pg_backend_pid()
        AND a.usesysid IS NOT NULL
        AND (a.backend_type = 'client backend' OR a.backend_type IS NULL)
      GROUP BY 1`,
  );

  const count = (state: string): number =>
    sessions.find((row) => row.state === state)?.count ?? 0;

  const [lock] = await query<{ held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks l
        WHERE l.locktype = 'advisory'
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.classid = $1::int::oid AND l.objid = $2::int::oid AND l.objsubid = 2
          AND l.pid <> pg_backend_pid()
     ) AS held`,
    [...SCHEMA_BOOTSTRAP_LOCK],
  );

  const [triggers] = await query<{ count: number }>(
    'SELECT count(*)::int AS count FROM pg_event_trigger',
  );

  return {
    relations: relations.map(({ name, kind }) => ({
      name,
      kind: RELATION_KINDS[kind] ?? kind,
    })),
    types: types.map(({ name }) => name),
    routines: routines.map(({ name }) => name),
    applicationTablesElsewhere: elsewhere.map(({ name }) => name),
    uuidExtension: {
      available: extension !== undefined,
      installedVersion: extension?.installedVersion ?? null,
      schema: extension?.schema ?? null,
    },
    sessions: {
      idle: count('idle'),
      busy: count('busy'),
      hidden: count('hidden'),
    },
    bootstrapLockHeld: lock.held,
    eventTriggers: triggers.count,
  };
};

export const isSchemaEmpty = (state: TargetState): boolean =>
  state.relations.length === 0 &&
  state.types.length === 0 &&
  state.routines.length === 0 &&
  state.applicationTablesElsewhere.length === 0;

/** Lo que impide crear el esquema aunque la base este vacia. */
export const findBlockers = (
  identity: ServerIdentity,
  state: TargetState,
): string[] => {
  const blockers: string[] = [];

  if (identity.schema === null)
    blockers.push(
      'The search_path of this connection resolves to no schema: there is no place to create the tables.',
    );
  else if (identity.schema !== 'public')
    blockers.push(
      `The default schema of this connection is "${identity.schema}", not "public": the role or the database changes search_path.`,
    );

  if (identity.inRecovery) blockers.push('The server is a read-only replica.');

  if (!identity.canCreate)
    blockers.push(
      'The role cannot create objects in the schema: it needs to be the owner of the database (as the Neon role that created it).',
    );

  if (!state.uuidExtension.available)
    blockers.push(
      'The server does not offer the uuid-ossp extension, which the uuid primary keys need.',
    );
  else if (
    state.uuidExtension.installedVersion &&
    state.uuidExtension.schema !== identity.schema
  )
    blockers.push(
      `uuid-ossp is installed in schema "${state.uuidExtension.schema}", not in "${identity.schema}".`,
    );

  if (state.sessions.busy > 0 || state.sessions.hidden > 0)
    blockers.push(
      `Other connections to this database are doing something: ${state.sessions.busy} running or inside a transaction, ${state.sessions.hidden} of another role whose state cannot be seen. Nothing may be changing the schema meanwhile.`,
    );

  if (state.bootstrapLockHeld)
    blockers.push(
      'Another process holds the bootstrap lock: it is initializing this database right now.',
    );

  return blockers;
};

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export type StatementKind = 'extension' | 'table' | 'index' | 'foreign-key';

export interface PlannedStatement {
  readonly sql: string;
  readonly kind: StatementKind;
  /** Tabla sobre la que actua (la que crea, si es `table`). */
  readonly table: string | null;
  /** Lo que crea: extension, tabla, indice o restriccion. */
  readonly object: string;
  readonly unique: boolean;
  readonly partial: boolean;
}

const STATEMENT_SHAPES: readonly {
  kind: StatementKind;
  pattern: RegExp;
  read: (match: RegExpMatchArray) => { table: string | null; object: string };
}[] = [
  {
    kind: 'extension',
    pattern: /^CREATE EXTENSION IF NOT EXISTS "(uuid-ossp)"$/,
    read: (match) => ({ table: null, object: match[1] }),
  },
  {
    kind: 'table',
    pattern: /^CREATE TABLE "([a-z_]+)" \(/,
    read: (match) => ({ table: match[1], object: match[1] }),
  },
  {
    kind: 'index',
    pattern: /^CREATE (?:UNIQUE )?INDEX "(\w+)" ON "([a-z_]+)" \(/,
    read: (match) => ({ table: match[2], object: match[1] }),
  },
  {
    kind: 'foreign-key',
    pattern: /^ALTER TABLE "([a-z_]+)" ADD CONSTRAINT "(\w+)" FOREIGN KEY \(/,
    read: (match) => ({ table: match[1], object: match[2] }),
  },
];

/** Palabras que una creacion no necesita, fuera de literales e identificadores. */
const FORBIDDEN_WORDS =
  /\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT|MERGE|RENAME|GRANT|REVOKE|COPY|OWNER|CALL|DO|EXECUTE|SECURITY|DISABLE)\b/i;

/**
 * Comprueba que el plan SOLO crea, y que crea exactamente las tablas de las
 * entidades: ni una mas, ni una menos, ni nada sobre otra tabla.
 */
export const validatePlan = (
  queries: readonly { query: string; parameters?: unknown[] }[],
  expectedTables: readonly string[],
): PlannedStatement[] => {
  const shortly = (sql: string) => sql.replace(/\s+/g, ' ').slice(0, 90);

  const statements = queries.map(({ query, parameters }): PlannedStatement => {
    if (parameters && parameters.length > 0)
      throw new SchemaBootstrapError(
        `The plan has a statement with parameters, which creating a schema does not need: ${shortly(query)}`,
      );

    const neutral = query
      .replace(/'[^']*'/g, "''")
      .replace(/"[^"]*"/g, '""')
      .replace(
        /\bON (DELETE|UPDATE) (CASCADE|RESTRICT|NO ACTION|SET NULL|SET DEFAULT)\b/g,
        '',
      );

    if (neutral.includes(';') || FORBIDDEN_WORDS.test(neutral))
      throw new SchemaBootstrapError(
        `The plan has a statement that does more than create: ${shortly(query)}`,
      );

    for (const { kind, pattern, read } of STATEMENT_SHAPES) {
      const match = query.match(pattern);

      if (match)
        return {
          sql: query,
          kind,
          ...read(match),
          unique: kind === 'index' && query.startsWith('CREATE UNIQUE '),
          partial: kind === 'index' && /\)\s+WHERE\s/.test(query),
        };
    }

    throw new SchemaBootstrapError(
      `The plan has a statement this command does not apply: ${shortly(query)}`,
    );
  });

  const created = statements
    .filter(({ kind }) => kind === 'table')
    .map(({ object }) => object);
  const missing = expectedTables.filter((table) => !created.includes(table));
  const extra = created.filter(
    (table, index) =>
      !expectedTables.includes(table) || created.indexOf(table) !== index,
  );

  if (missing.length > 0 || extra.length > 0)
    throw new SchemaBootstrapError(
      `The plan does not create exactly the tables of the entities (missing: ${missing.join(', ') || 'none'}; unexpected or repeated: ${extra.join(', ') || 'none'}).`,
    );

  const outside = statements.filter(
    ({ table }) => table !== null && !created.includes(table),
  );

  if (outside.length > 0)
    throw new SchemaBootstrapError(
      `The plan changes tables it does not create: ${outside.map(({ sql }) => shortly(sql)).join(' | ')}`,
    );

  return statements;
};

/** El SQL que TypeORM generaria para este esquema, sin ejecutar nada. */
export const pendingSchemaStatements = async (
  dataSource: DataSource,
): Promise<{ query: string; parameters?: unknown[] }[]> => {
  const { upQueries } = await dataSource.driver.createSchemaBuilder().log();

  return upQueries.map(({ query, parameters }) => ({
    query,
    parameters: parameters as unknown[] | undefined,
  }));
};

/** El plan completo: la extension, si falta, y lo que propone TypeORM. */
export const planSchema = async (
  dataSource: DataSource,
  state: TargetState,
  expectedTables: readonly string[],
): Promise<PlannedStatement[]> => {
  const typeorm = await pendingSchemaStatements(dataSource);

  return validatePlan(
    [
      ...(state.uuidExtension.installedVersion
        ? []
        : [{ query: UUID_EXTENSION_STATEMENT }]),
      ...typeorm,
    ],
    expectedTables,
  );
};

/**
 * Lo que el usuario confirma: ESTA base (por su identidad, no por su URL) y
 * ESTE plan. Si cualquiera de los dos cambia entre `--check` y `--execute`, el
 * token deja de coincidir y no se aplica nada.
 */
export const confirmationToken = (
  target: DatabaseTarget,
  identity: ServerIdentity,
  plan: readonly PlannedStatement[],
): string => {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        target: target.fingerprint,
        database: identity.database,
        databaseOid: identity.databaseOid,
        systemIdentifier: identity.systemIdentifier,
        neonTimeline: identity.neonTimeline,
        schema: identity.schema,
        plan: plan.map(({ sql }) => sql),
      }),
    )
    .digest('hex')
    .slice(0, 12);

  return `${identity.database.replace(/[^A-Za-z0-9_-]/g, '_')}-${digest}`;
};

// ---------------------------------------------------------------------------
// Conexion de solo lectura
// ---------------------------------------------------------------------------

/** El cliente de `pg` detras de un QueryRunner de TypeORM. */
interface PgClientLike {
  connection?: { stream?: unknown };
}

/**
 * Identidad y estado en una transaccion READ ONLY: aunque se colara una
 * escritura, PostgreSQL la rechazaria.
 */
export const inspectTarget = async (
  dataSource: DataSource,
  applicationTables: readonly string[],
): Promise<{
  transport: Transport;
  identity: ServerIdentity;
  state: TargetState | null;
}> => {
  const runner = dataSource.createQueryRunner();

  try {
    const client = (await runner.connect()) as PgClientLike;
    const transport = describeTransport(client.connection?.stream);
    const query = queryOn(runner);

    await runner.query('START TRANSACTION READ ONLY');

    try {
      const [identity] = await query<ServerIdentity>(IDENTITY_SQL);
      const state =
        identity.schema === null
          ? null
          : await inspectState(query, identity.schema, applicationTables);

      await runner.query('COMMIT');

      return { transport, identity, state };
    } catch (error) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await runner.release();
  }
};

// ---------------------------------------------------------------------------
// Aplicacion
// ---------------------------------------------------------------------------

/**
 * Aplica el plan en UNA transaccion: o queda todo, o no queda nada.
 *
 * Dentro de ella, y antes de crear nada, toma el cerrojo de inicializacion y
 * vuelve a comprobar que la base sigue vacia y sin nadie trabajando en ella.
 */
export const applyPlan = async (
  dataSource: DataSource,
  guard: StatementGuard,
  plan: readonly PlannedStatement[],
  schema: string,
  applicationTables: readonly string[],
): Promise<void> => {
  const runner = dataSource.createQueryRunner();
  const query = queryOn(runner);

  await runner.connect();

  try {
    await runner.query('START TRANSACTION');
    await runner.query(`SET LOCAL lock_timeout = '10s'`);
    await runner.query(`SET LOCAL statement_timeout = '120s'`);
    await runner.query(`SET LOCAL idle_in_transaction_session_timeout = '60s'`);

    const [{ locked }] = await query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1, $2) AS locked',
      [...SCHEMA_BOOTSTRAP_LOCK],
    );

    if (!locked)
      throw new SchemaBootstrapError(
        'Another process took the bootstrap lock first: it is initializing this database. Nothing was changed.',
      );

    const state = await inspectState(query, schema, applicationTables);

    if (!isSchemaEmpty(state))
      throw new SchemaBootstrapError(
        'The database stopped being empty after the checks. Nothing was changed.',
        EXIT_NOT_EMPTY,
      );

    if (state.sessions.busy > 0 || state.sessions.hidden > 0)
      throw new SchemaBootstrapError(
        'Another connection started working on this database after the checks. Nothing was changed.',
      );

    guard.authorize(plan.map(({ sql }) => sql));

    try {
      for (const { sql } of plan) await runner.query(sql);
    } finally {
      guard.revoke();
    }

    const [{ created }] = await query<{ created: number }>(
      `SELECT count(*)::int AS created
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname = ANY($2)`,
      [schema, [...applicationTables]],
    );

    if (created !== applicationTables.length)
      throw new SchemaBootstrapError(
        `After applying the plan there are ${created} of the ${applicationTables.length} tables: it was undone.`,
      );

    await runner.query('COMMIT');
  } catch (error) {
    // Si la transaccion ya termino, ROLLBACK solo avisa; si no, deshace todo.
    await runner.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await runner.release();
  }
};

// ---------------------------------------------------------------------------
// Verificacion
// ---------------------------------------------------------------------------

/** Lo que hay en el catalogo del esquema. */
export interface SchemaCatalog {
  readonly tables: readonly string[];
  readonly columns: readonly {
    table: string;
    column: string;
    nullable: boolean;
    default: string | null;
  }[];
  readonly indexes: readonly {
    table: string;
    name: string;
    unique: boolean;
    primary: boolean;
    predicate: string | null;
  }[];
  readonly constraints: readonly {
    table: string;
    name: string;
    type: string;
    referenced: string | null;
    onDelete: string;
  }[];
  readonly enumTypes: readonly string[];
  readonly uuidExtension: string | null;
  /** Filas de cada tabla de las entidades que existe. */
  readonly rows: Readonly<Record<string, number>>;
}

/** Lee el catalogo en una transaccion READ ONLY y suelta la conexion. */
export const readCatalog = async (
  dataSource: DataSource,
  schema: string,
): Promise<SchemaCatalog> => {
  const runner = dataSource.createQueryRunner();
  const query = queryOn(runner);

  await runner.connect();

  try {
    await runner.query('START TRANSACTION READ ONLY');

    const tables = (
      await query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
        [schema],
      )
    ).map(({ name }) => name);

    const columns = await query<SchemaCatalog['columns'][number]>(
      `SELECT c.relname AS "table", a.attname AS "column", NOT a.attnotnull AS nullable,
              pg_get_expr(ad.adbin, ad.adrelid) AS "default"
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
      [schema],
    );

    const indexes = await query<SchemaCatalog['indexes'][number]>(
      `SELECT t.relname AS "table", i.relname AS name, x.indisunique AS "unique",
              x.indisprimary AS "primary", pg_get_expr(x.indpred, x.indrelid) AS predicate
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_class t ON t.oid = x.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1`,
      [schema],
    );

    const constraints = await query<SchemaCatalog['constraints'][number]>(
      `SELECT t.relname AS "table", c.conname AS name, c.contype::text AS type,
              r.relname AS referenced, c.confdeltype::text AS "onDelete"
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         LEFT JOIN pg_class r ON r.oid = c.confrelid
        WHERE n.nspname = $1`,
      [schema],
    );

    const enumTypes = (
      await query<{ name: string }>(
        `SELECT t.typname AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = $1 AND t.typtype = 'e'`,
        [schema],
      )
    ).map(({ name }) => name);

    const [extension] = await query<{ version: string }>(
      `SELECT extversion AS version FROM pg_extension WHERE extname = 'uuid-ossp'`,
    );

    const rows: Record<string, number> = {};

    for (const { tableName } of dataSource.entityMetadatas)
      if (tables.includes(tableName)) {
        const [{ count }] = await query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "${schema}"."${tableName}"`,
        );
        rows[tableName] = count;
      }

    await runner.query('COMMIT');

    return {
      tables,
      columns,
      indexes,
      constraints,
      enumTypes,
      uuidExtension: extension?.version ?? null,
      rows,
    };
  } catch (error) {
    await runner.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await runner.release();
  }
};

export interface VerificationReport {
  readonly problems: readonly string[];
  readonly tables: number;
  readonly columns: number;
  readonly primaryKeys: number;
  readonly indexes: number;
  readonly uniqueIndexes: number;
  readonly partialIndexes: number;
  readonly uniqueConstraints: number;
  readonly checks: number;
  readonly foreignKeys: number;
  readonly enumTypes: number;
  readonly uuidExtension: string | null;
  readonly rows: Readonly<Record<string, number>>;
  /** Lo que TypeORM todavia aplicaria: tiene que ser nada. */
  readonly pending: readonly string[];
}

const ON_DELETE_CODES: Record<string, string> = {
  CASCADE: 'c',
  RESTRICT: 'r',
  'SET NULL': 'n',
  'NO ACTION': 'a',
  'SET DEFAULT': 'd',
};

/**
 * El unico problema que no es del esquema: una tabla con filas. Para una base
 * recien creada es un fallo; para una base en uso (`npm run
 * db:migrate:production -- --verify`), lo normal.
 */
export const rowsProblem = (table: string, rows: number): string =>
  `Table ${table} has ${rows} row(s): a new schema starts empty.`;

/**
 * El catalogo contra las entidades: tablas, columnas (nulabilidad y default de
 * los uuid), clave primaria, indices (unicidad y condicion), restricciones
 * unicas y CHECK, claves foraneas (tabla y ON DELETE), enums, la extension y
 * filas. `synchronize` no compara la condicion de un indice parcial: aqui si.
 */
export const compareCatalog = (
  metadatas: DataSource['entityMetadatas'],
  catalog: SchemaCatalog,
  pending: readonly string[],
): VerificationReport => {
  const problems: string[] = [];
  const declaredTables = metadatas.map(({ tableName }) => tableName);
  let columns = 0;
  let indexes = 0;
  let uniqueIndexes = 0;
  let partialIndexes = 0;

  for (const metadata of metadatas) {
    const table = metadata.tableName;

    if (!catalog.tables.includes(table)) {
      problems.push(`Table ${table} does not exist.`);
      continue;
    }

    const rows = catalog.rows[table] ?? 0;

    if (rows > 0) problems.push(rowsProblem(table, rows));

    const actualColumns = catalog.columns.filter(
      (column) => column.table === table,
    );
    const declared = metadata.columns.filter(
      (column) => !column.isVirtualProperty,
    );

    columns += declared.length;

    for (const column of declared) {
      const actual = actualColumns.find(
        (candidate) => candidate.column === column.databaseName,
      );

      if (!actual) {
        problems.push(`Column ${table}.${column.databaseName} does not exist.`);
        continue;
      }

      if (actual.nullable !== column.isNullable)
        problems.push(
          `Column ${table}.${column.databaseName} is ${actual.nullable ? 'nullable' : 'NOT NULL'} and the entity says the opposite.`,
        );

      if (
        column.generationStrategy === 'uuid' &&
        actual.default !== 'uuid_generate_v4()'
      )
        problems.push(
          `Column ${table}.${column.databaseName} does not default to uuid_generate_v4().`,
        );
    }

    for (const actual of actualColumns)
      if (!declared.some((column) => column.databaseName === actual.column))
        problems.push(
          `Column ${table}.${actual.column} is not declared by the entity.`,
        );

    const constraints = catalog.constraints.filter(
      (constraint) => constraint.table === table,
    );

    if (!constraints.some(({ type }) => type === 'p'))
      problems.push(`Table ${table} has no primary key.`);

    for (const index of metadata.indices) {
      const actual = catalog.indexes.find(
        (candidate) =>
          candidate.table === table && candidate.name === index.name,
      );

      indexes += 1;
      if (index.isUnique) uniqueIndexes += 1;
      if (index.where) partialIndexes += 1;

      if (!actual) {
        problems.push(`Index ${index.name} on ${table} does not exist.`);
        continue;
      }

      if (actual.unique !== index.isUnique)
        problems.push(
          `Index ${index.name} is ${actual.unique ? '' : 'not '}unique and the entity says the opposite.`,
        );

      if (!index.where) {
        if (actual.predicate)
          problems.push(
            `Index ${index.name} has a condition the entity does not declare.`,
          );
        continue;
      }

      // PostgreSQL reescribe la condicion (`IN (...)` pasa a `= ANY (ARRAY[...])`):
      // se exige que conserve cada literal y cada `IS [NOT] NULL`.
      const fragments = [
        ...(index.where.match(/'[^']*'/g) ?? []),
        ...(index.where.match(/IS (NOT )?NULL/g) ?? []),
      ];
      const predicate = actual.predicate;

      if (
        !predicate ||
        fragments.some((fragment) => !predicate.includes(fragment))
      )
        problems.push(
          `Index ${index.name} does not have the condition ${index.where}.`,
        );
    }

    for (const unique of metadata.uniques)
      if (
        !constraints.some(
          ({ type, name }) => type === 'u' && name === unique.name,
        )
      )
        problems.push(
          `Unique constraint ${unique.name} on ${table} does not exist.`,
        );

    for (const check of metadata.checks)
      if (
        !constraints.some(
          ({ type, name }) => type === 'c' && name === check.name,
        )
      )
        problems.push(
          `Check constraint ${check.name} on ${table} does not exist.`,
        );

    for (const foreignKey of metadata.foreignKeys) {
      const actual = constraints.find(
        ({ type, name }) => type === 'f' && name === foreignKey.name,
      );
      const referenced = foreignKey.referencedEntityMetadata.tableName;
      const onDelete = foreignKey.onDelete ?? 'NO ACTION';

      if (!actual)
        problems.push(
          `Foreign key ${foreignKey.name} on ${table} does not exist.`,
        );
      else if (actual.referenced !== referenced)
        problems.push(
          `Foreign key ${foreignKey.name} references ${actual.referenced} instead of ${referenced}.`,
        );
      else if (actual.onDelete !== ON_DELETE_CODES[onDelete])
        problems.push(
          `Foreign key ${foreignKey.name} does not have ON DELETE ${onDelete}.`,
        );
    }
  }

  for (const table of catalog.tables)
    if (!declaredTables.includes(table))
      problems.push(`Table ${table} is not declared by any entity.`);

  const declaredEnums = metadatas.flatMap((metadata) =>
    metadata.columns.filter(({ type }) => type === 'enum'),
  ).length;

  if (catalog.enumTypes.length !== declaredEnums)
    problems.push(
      `The schema has ${catalog.enumTypes.length} enum type(s) and the entities declare ${declaredEnums}.`,
    );

  if (!catalog.uuidExtension)
    problems.push('The uuid-ossp extension is not installed.');

  if (pending.length > 0)
    problems.push(
      `TypeORM still finds ${pending.length} statement(s) to apply.`,
    );

  const ofType = (type: string) =>
    catalog.constraints.filter(
      (constraint) =>
        constraint.type === type && declaredTables.includes(constraint.table),
    ).length;

  return {
    problems,
    tables: catalog.tables.filter((table) => declaredTables.includes(table))
      .length,
    columns,
    primaryKeys: ofType('p'),
    indexes,
    uniqueIndexes,
    partialIndexes,
    uniqueConstraints: ofType('u'),
    checks: ofType('c'),
    foreignKeys: ofType('f'),
    enumTypes: catalog.enumTypes.length,
    uuidExtension: catalog.uuidExtension,
    rows: catalog.rows,
    pending,
  };
};

/**
 * Verificacion completa y de solo lectura: el catalogo, y despues (con la
 * conexion ya devuelta al pool) el diff de TypeORM.
 */
export const verifySchema = async (
  dataSource: DataSource,
  schema: string,
): Promise<VerificationReport> => {
  const catalog = await readCatalog(dataSource, schema);
  const pending = (await pendingSchemaStatements(dataSource)).map(
    ({ query }) => query,
  );

  return compareCatalog(dataSource.entityMetadatas, catalog, pending);
};
