import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  rowsProblem,
  ServerIdentity,
  VerificationReport,
} from '../schema-bootstrap/schema-bootstrap.database';
import {
  EXIT_REFUSED,
  parseDatabaseTarget,
} from '../schema-bootstrap/schema-bootstrap.target';
import {
  classifyMigration,
  createdTables,
  fileOptions,
  LoadedMigration,
  loadMigrations,
  migrationBody,
  migrationToken,
  parseMigrationArguments,
  runSchemaMigrations,
  schemaProblems,
} from './schema-migrations.cli';
import {
  SCHEMA_MIGRATIONS,
  SchemaMigration,
} from './schema-migrations.registry';

/**
 * Lo que `npm run db:migrate:production` decide ANTES de conectar con ninguna
 * base, y la lista de migraciones contra sus ficheros. Lo que hace contra
 * PostgreSQL esta en test/schema-migrations.db-spec.ts.
 */
const REPO_ROOT = join(__dirname, '..', '..', '..');
const PASSWORD = 'Db-Password-7Hq2';
const PRODUCTION = `postgresql://app_owner:${PASSWORD}@ep-quiet-sky-a1b2c3d4-pooler.c-2.us-east-1.aws.neon.tech/neondb?sslmode=verify-full`;

const file = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');

describe('parseMigrationArguments', () => {
  const root = join(tmpdir(), 'repo');

  it('por defecto, .env.production y .env de la raiz del repositorio', () => {
    expect(parseMigrationArguments(['--verify'], root)).toEqual({
      mode: 'verify',
      confirm: null,
      envFile: join(root, '.env.production'),
      devEnvFile: join(root, '.env'),
    });
  });

  it('exactamente un modo, y --confirm solo con --execute', () => {
    expect(() => parseMigrationArguments([], root)).toThrow(
      /exactly one of --check, --execute or --verify/,
    );
    expect(() =>
      parseMigrationArguments(['--check', '--execute'], root),
    ).toThrow(/exactly one/);
    expect(() =>
      parseMigrationArguments(['--check', '--confirm', 'x'], root),
    ).toThrow(/--confirm only goes with --execute/);
    expect(() =>
      parseMigrationArguments(['--execute', '--confirm'], root),
    ).toThrow(/--confirm needs a value/);
    expect(() => parseMigrationArguments(['--check', 'secret'], root)).toThrow(
      /\(a value without an option\)/,
    );
    expect(
      parseMigrationArguments(
        [
          '--execute',
          '--confirm',
          't',
          '--env-file',
          'a',
          '--dev-env-file',
          'b',
        ],
        root,
      ),
    ).toEqual({ mode: 'execute', confirm: 't', envFile: 'a', devEnvFile: 'b' });
  });
});

describe('fileOptions', () => {
  const root = join(tmpdir(), 'repo');

  it('el comando que imprime --check repite los ficheros que no son los de por defecto', () => {
    expect(fileOptions(parseMigrationArguments(['--check'], root), root)).toBe(
      '',
    );
    expect(
      fileOptions(
        parseMigrationArguments(
          [
            '--check',
            '--env-file',
            'C:\\x y\\.env.production',
            '--dev-env-file',
            'd.env',
          ],
          root,
        ),
        root,
      ),
    ).toBe(' --env-file "C:\\x y\\.env.production" --dev-env-file "d.env"');
  });
});

describe('migrationBody', () => {
  const wrap = (body: string) =>
    `-- comentario\n\nBEGIN;\n${body}\nCOMMIT;\n-- fin\n`;

  it('el fichero real: todo lo que hay entre BEGIN; y COMMIT;, sin ellos', () => {
    const up = file('migrations/20261222_admin_deletion.up.sql');
    const body = migrationBody(up, 'up');

    expect(body.startsWith('-- Una espera larga')).toBe(true);
    expect(body).toContain(`SET LOCAL lock_timeout = '5s';`);
    expect(
      body.endsWith(`CHECK ("deletedAt" IS NULL OR NOT "isActive");`),
    ).toBe(true);
    expect(body).not.toMatch(/^\s*(BEGIN|COMMIT);/m);
    // Mismo texto: nada se reescribe.
    expect(up.replace(/\r\n/g, '\n')).toContain(body);
  });

  it('un bloque DO con BEGIN, END IF y END $$ no es control de transaccion', () => {
    const down = file('migrations/20261222_admin_deletion.down.sql');

    expect(migrationBody(down, 'down')).toContain('DO $$');
  });

  it('CRLF da el mismo cuerpo', () => {
    const body = 'ALTER TABLE "a" ADD "b" text;';

    expect(migrationBody(wrap(body).replace(/\n/g, '\r\n'), 'f')).toBe(body);
  });

  it.each([
    ['sin BEGIN', 'ALTER TABLE "a" ADD "b" text;\nCOMMIT;'],
    ['sin COMMIT', 'BEGIN;\nALTER TABLE "a" ADD "b" text;'],
    ['vacia', 'BEGIN;\nCOMMIT;'],
    [
      'BEGIN en la misma linea',
      'BEGIN; ALTER TABLE "a" ADD "b" text;\nCOMMIT;',
    ],
  ])('rechaza un fichero %s', (_, sql) => {
    expect(() => migrationBody(sql, 'f.sql')).toThrow(
      /f\.sql is not a migration this command applies/,
    );
  });

  it.each([
    ['COMMIT', 'ALTER TABLE "a" ADD "b" text;\nCOMMIT;\nDROP TABLE "a";'],
    ['ROLLBACK', 'ROLLBACK;'],
    ['SAVEPOINT', 'SAVEPOINT s1;\nALTER TABLE "a" ADD "b" text;'],
    ['RELEASE', 'RELEASE SAVEPOINT s1;'],
    ['START', 'START TRANSACTION;'],
    ['BEGIN', 'ALTER TABLE "a" ADD "b" text; BEGIN;'],
    ['END', 'END;'],
  ])('rechaza %s entre el BEGIN y el COMMIT', (word, body) => {
    expect(() => migrationBody(wrap(body), 'f.sql')).toThrow(
      new RegExp(`controls the transaction itself.*\\(${word}\\)`),
    );
  });

  it('rechaza CONCURRENTLY, que no corre dentro de una transaccion', () => {
    expect(() =>
      migrationBody(
        wrap('CREATE INDEX CONCURRENTLY "i" ON "a" ("b");'),
        'f.sql',
      ),
    ).toThrow(/CONCURRENTLY/);
  });
});

describe('SCHEMA_MIGRATIONS', () => {
  it('nombres unicos y en orden, y cada fichero es migrations/<nombre>.up.sql', () => {
    const names = SCHEMA_MIGRATIONS.map(({ name }) => name);

    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(names);
    for (const { name, file: path } of SCHEMA_MIGRATIONS)
      expect(path).toBe(`migrations/${name}.up.sql`);
  });

  it('cada fichero existe, tiene la forma que aplica el comando y nombra cada objeto que declara', () => {
    const loaded = loadMigrations(REPO_ROOT);

    expect(loaded).toHaveLength(SCHEMA_MIGRATIONS.length);
    for (const { migration, body, sha256 } of loaded) {
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(migration.changes.length).toBeGreaterThan(0);
      for (const change of migration.changes) {
        expect(body).toContain(`"${change.name}"`);
        expect(body).toContain(`"${change.table}"`);
      }
    }
  });

  it('20261222_admin_deletion: lo que crea y lo que quita', () => {
    expect(SCHEMA_MIGRATIONS[0].changes).toEqual([
      { kind: 'column', table: 'users', name: 'deletedAt', change: 'adds' },
      { kind: 'column', table: 'devices', name: 'deletedAt', change: 'adds' },
      {
        kind: 'index',
        table: 'users',
        name: 'IDX_users_email_live',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'users',
        name: 'UQ_97672ac88f789774dd47f7c8be3',
        change: 'drops',
      },
      {
        kind: 'constraint',
        table: 'users',
        name: 'CHK_users_deleted_inactive',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'devices',
        name: 'CHK_devices_deleted_inactive',
        change: 'adds',
      },
    ]);
  });

  it('una tabla declarada como `table` lleva su propio nombre en `name`', () => {
    for (const { changes } of SCHEMA_MIGRATIONS)
      for (const change of changes.filter(({ kind }) => kind === 'table'))
        expect(change.name).toBe(change.table);
  });

  it('20261223_device_application_inventory: crea dos tablas, con sus columnas y restricciones, y no toca nada existente', () => {
    const migration = SCHEMA_MIGRATIONS.find(
      ({ name }) => name === '20261223_device_application_inventory',
    )!;
    const [loaded] = loadMigrations(REPO_ROOT, [migration]);
    const of = (table: string, kind: string) =>
      migration.changes
        .filter((change) => change.table === table && change.kind === kind)
        .map(({ name }) => name);

    expect(SCHEMA_MIGRATIONS[1]).toBe(migration);
    expect(migration.changes.every(({ change }) => change === 'adds')).toBe(
      true,
    );
    expect([...createdTables([loaded])].sort()).toEqual([
      'device_application_inventories',
      'device_applications',
    ]);
    expect(of('device_application_inventories', 'column')).toEqual([
      'deviceId',
      'reportedAt',
    ]);
    expect(of('device_application_inventories', 'constraint')).toEqual([
      'PK_device_application_inventories',
      'FK_device_application_inventories_device',
    ]);
    expect(of('device_applications', 'column')).toEqual([
      'deviceId',
      'packageId',
      'installed',
      'versionName',
      'versionCode',
    ]);
    expect(of('device_applications', 'constraint')).toEqual([
      'PK_device_applications',
      'CHK_device_applications_version_when_installed',
      'FK_device_applications_inventory',
    ]);
    // Solo crea: ni ALTER de una tabla existente salvo para agregar sus claves
    // foraneas a las tablas nuevas, ni DROP.
    expect(loaded.body).not.toMatch(/\bDROP\b/i);
    expect(
      loaded.body.match(/ALTER TABLE "([^"]+)"/g)?.map((alter) => alter),
    ).toEqual([
      'ALTER TABLE "device_application_inventories"',
      'ALTER TABLE "device_applications"',
    ]);
    expect(loaded.body).toContain(`SET LOCAL lock_timeout = '5s';`);
  });

  it('20261228_device_alias: agrega solo la columna, sin NOT NULL ni valor por defecto; su vuelta atras solo la quita', () => {
    const migration = SCHEMA_MIGRATIONS.at(-1)!;
    const [loaded] = loadMigrations(REPO_ROOT, [migration]);
    const statements = (body: string) =>
      body
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('--'));

    expect(migration.name).toBe('20261228_device_alias');
    expect(migration.changes).toEqual([
      { kind: 'column', table: 'devices', name: 'alias', change: 'adds' },
    ]);
    expect(statements(loaded.body)).toEqual([
      `SET LOCAL lock_timeout = '5s';`,
      'ALTER TABLE "devices" ADD "alias" text;',
    ]);
    expect(
      statements(
        migrationBody(
          file('migrations/20261228_device_alias.down.sql'),
          'down',
        ),
      ),
    ).toEqual([
      `SET LOCAL lock_timeout = '5s';`,
      'ALTER TABLE "devices" DROP COLUMN "alias";',
    ]);
  });

  it('20261223, vuelta atras: borra las dos tablas, la que cuelga primero', () => {
    const down = migrationBody(
      file('migrations/20261223_device_application_inventory.down.sql'),
      'down',
    );

    expect(
      down
        .split('\n')
        .filter((line) => /^\s*DROP/.test(line))
        .map((line) => line.trim()),
    ).toEqual([
      'DROP TABLE "device_applications";',
      'DROP TABLE "device_application_inventories";',
    ]);
  });

  it('un fichero que falta lo dice antes de conectar', () => {
    const missing: SchemaMigration = {
      name: '29990101_missing',
      file: 'migrations/29990101_missing.up.sql',
      changes: [{ kind: 'column', table: 'a', name: 'b', change: 'adds' }],
    };

    expect(() => loadMigrations(REPO_ROOT, [missing])).toThrow(
      /migrations\/29990101_missing\.up\.sql/,
    );
  });
});

describe('classifyMigration', () => {
  const adds = {
    kind: 'column',
    table: 't',
    name: 'c',
    change: 'adds',
  } as const;
  const drops = {
    kind: 'constraint',
    table: 't',
    name: 'u',
    change: 'drops',
  } as const;

  it('pendiente: lo que crea no existe y lo que quita si', () => {
    expect(
      classifyMigration([
        { change: adds, present: false },
        { change: drops, present: true },
      ]),
    ).toBe('pending');
  });

  it('aplicada: al reves', () => {
    expect(
      classifyMigration([
        { change: adds, present: true },
        { change: drops, present: false },
      ]),
    ).toBe('applied');
  });

  it('a medias: cualquier mezcla', () => {
    expect(
      classifyMigration([
        { change: adds, present: true },
        { change: drops, present: true },
      ]),
    ).toBe('partial');
    expect(
      classifyMigration([
        { change: adds, present: false },
        { change: drops, present: false },
      ]),
    ).toBe('partial');
  });
});

describe('migrationToken', () => {
  const identity: ServerIdentity = {
    database: 'neondb',
    databaseOid: '16391',
    schema: 'public',
    serverVersion: '18.7',
    inRecovery: false,
    canCreate: true,
    systemIdentifier: '7400000000000000001',
    neonTimeline: 'a1b2c3',
  };
  const target = parseDatabaseTarget(PRODUCTION, 'production');
  const [loaded] = loadMigrations(REPO_ROOT);

  it('cubre la base, las migraciones pendientes y el contenido de sus ficheros', () => {
    const token = migrationToken(target, identity, [loaded]);

    expect(token).toMatch(/^neondb-migrate-[0-9a-f]{12}$/);
    expect(migrationToken(target, identity, [loaded])).toBe(token);
    expect(
      migrationToken(target, { ...identity, neonTimeline: 'other' }, [loaded]),
    ).not.toBe(token);
    expect(
      migrationToken(target, { ...identity, databaseOid: '1' }, [loaded]),
    ).not.toBe(token);
    expect(
      migrationToken(target, identity, [
        { ...loaded, sha256: '0'.repeat(64) } as LoadedMigration,
      ]),
    ).not.toBe(token);
    expect(migrationToken(target, identity, [])).not.toBe(token);
    expect(token).not.toContain(PASSWORD);
  });
});

describe('schemaProblems', () => {
  it('quita solo las filas: en una base en uso no son un problema', () => {
    const report = {
      problems: [
        rowsProblem('users', 5),
        'Column users.deletedAt does not exist.',
        rowsProblem('devices', 2),
      ],
      rows: { users: 5, devices: 2, remote_sessions: 0 },
    } as unknown as VerificationReport;

    expect(schemaProblems(report)).toEqual([
      'Column users.deletedAt does not exist.',
    ]);
  });
});

describe('runSchemaMigrations, antes de conectar', () => {
  let dir: string;
  let lines: string[];

  const run = (argv: string[], env: Record<string, string> = {}) =>
    runSchemaMigrations(argv, {
      repoRoot: dir,
      env,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rc-migrate-'));
    lines = [];
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('--execute sin --confirm se detiene sin leer ningun fichero', async () => {
    // Ni migraciones ni ficheros de variables en `dir`: no llega a buscarlos.
    expect(await run(['--execute'])).toBe(EXIT_REFUSED);
    expect(lines.join('\n')).toMatch(/--execute needs --confirm <token>/);
  });

  it('con DATABASE_URL o PG* en el entorno no hace nada', async () => {
    expect(await run(['--check'], { PGPASSWORD: 'x' })).toBe(EXIT_REFUSED);
    expect(lines.join('\n')).toMatch(/already has PGPASSWORD/);
  });

  it('las dos URL a la misma base: se detiene sin conectar, y no imprime la contrasena', async () => {
    mkdirSync(join(dir, 'migrations'));
    for (const { file: path } of SCHEMA_MIGRATIONS)
      writeFileSync(join(dir, path), file(path));
    writeFileSync(join(dir, '.env.production'), `DATABASE_URL=${PRODUCTION}\n`);
    writeFileSync(
      join(dir, '.env'),
      `DATABASE_URL=${PRODUCTION.replace('-pooler', '')}\n`,
    );

    expect(await run(['--check'])).toBe(EXIT_REFUSED);

    const output = lines.join('\n');

    expect(output).toMatch(/point to the same database/);
    expect(output).not.toContain(PASSWORD);
  });
});

describe('quien lo ejecuta', () => {
  it('solo `db:migrate:production`; ni un start ni el despliegue', () => {
    const { scripts } = JSON.parse(file('package.json')) as {
      scripts: Record<string, string>;
    };

    expect(
      Object.entries(scripts)
        .filter(([, command]) => command.includes('migrate-production-schema'))
        .map(([name]) => name),
    ).toEqual(['db:migrate:production']);

    for (const path of [
      '.github/workflows/deploy.yml',
      'infra/backend/bin/rc-backend-deploy',
      'infra/backend/ci/build-artifact.sh',
      'infra/backend/ci/deploy-over-ssh.sh',
      'infra/backend/ci/smoke-test.sh',
      'infra/backend/systemd/remote-control-backend.service',
      'infra/backend/setup-vps.sh',
    ])
      expect(file(path)).not.toMatch(
        /db:migrate|migrate-production-schema|schema-migrations/,
      );
  });
});
