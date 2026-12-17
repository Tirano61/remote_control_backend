import * as bcrypt from 'bcrypt';
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { AddressInfo, connect, createServer, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import {
  ADMIN_BOOTSTRAP_APPLICATION_NAME,
  EXIT_ADMIN_EXISTS,
  EXIT_ADMIN_OK,
  EXIT_ADMIN_REFUSED,
  runProductionAdminBootstrap,
} from '../src/auth/bootstrap-admin-production';
import { hashPassword, verifyPassword } from '../src/auth/password';
import {
  PromptCancelledError,
  TerminalPrompt,
} from '../src/common/terminal-prompt';
import { SCHEMA_BOOTSTRAP_ENTITIES } from '../src/database/schema-bootstrap/schema-bootstrap.entities';

/**
 * `npm run bootstrap:admin:production` contra PostgreSQL real.
 *
 * Cada caso crea su propia base, propiedad de un rol SIN superusuario (como el
 * dueno de la base en Neon), con el esquema que crea TypeORM. Las URL llevan una
 * contrasena que nunca puede aparecer en la salida, y la del administrador
 * tampoco. Solo corre contra un PostgreSQL local: nunca Neon.
 */
const ADMIN_URL = process.env.DATABASE_URL?.trim() ?? '';
const REPO_ROOT = join(__dirname, '..');
const OWNER = 'rc_admin_bootstrap_owner';
const PASSWORD = 'Db-Spec-Secret-4tWz';
const ADMIN_PASSWORD = 'Admin-Prod-Pass-2026';
/** El minimo de produccion justo: 10 caracteres. */
const TEN_CHARACTER_PASSWORD = 'Ten-Chars1';
const ANSWERS = [
  '  First.Admin@Example.NET ',
  '  Primer Administrador ',
  ADMIN_PASSWORD,
  ADMIN_PASSWORD,
];

/** Lo que no son lecturas ni control de la transaccion. */
const writesOf = (statements: readonly string[]) =>
  statements.filter(
    (sql) =>
      !/^\s*(SELECT|SHOW|START TRANSACTION|COMMIT|ROLLBACK|SET LOCAL)\b/i.test(
        sql,
      ),
  );

const tokenOf = (output: string): string => {
  const match = output.match(/--execute --confirm (\S+)/);

  if (!match) throw new Error(`--check did not print a token:\n${output}`);

  return match[1];
};

/** Respuestas fijas; sin mas respuestas, como Ctrl+C. */
const scripted = (answers: readonly string[]) => {
  const queue = [...answers];
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    const answer = queue.shift();

    return answer === undefined
      ? Promise.reject(new PromptCancelledError())
      : Promise.resolve(answer);
  };

  return { asked, prompt: { ask: next, askSecret: next } as TerminalPrompt };
};

const waitFor = async (
  condition: () => Promise<boolean>,
  timeoutMs = 5000,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return condition();
};

interface UserRow {
  email: string;
  fullName: string;
  roles: string[];
  isActive: boolean;
  tokenVersion: number;
  password: string;
}

describe('primer administrador de produccion contra PostgreSQL', () => {
  let admin: Client;
  let dir: string;
  let host: string;
  let port: number;
  let development: string;
  const databases: string[] = [];
  const outputs: string[] = [];

  const adminUrlFor = (database: string): string => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${database}`;
    return url.toString();
  };

  const urlOf = (database: string, at = port): string =>
    `postgresql://${OWNER}:${PASSWORD}@${host}:${at}/${database}`;

  /** Una base nueva de su dueno, con el esquema de las entidades (o sin el). */
  const createDatabase = async (
    label: string,
    schema = true,
  ): Promise<string> => {
    const name = `rc_ab_${label}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    await admin.query(`CREATE DATABASE "${name}" OWNER ${OWNER}`);
    databases.push(name);

    if (schema) {
      const dataSource = new DataSource({
        type: 'postgres',
        url: urlOf(name),
        entities: [...SCHEMA_BOOTSTRAP_ENTITIES],
        synchronize: true,
      });

      await dataSource.initialize();
      await dataSource.destroy();
    }

    return name;
  };

  const onDatabase = async <T>(
    database: string,
    work: (client: Client) => Promise<T>,
  ): Promise<T> => {
    const client = new Client({ connectionString: adminUrlFor(database) });

    await client.connect();

    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };

  const usersOf = (database: string): Promise<UserRow[]> =>
    onDatabase(
      database,
      async (client) =>
        (
          await client.query<UserRow>(
            'SELECT "email", "fullName", "roles", "isActive", "tokenVersion", "password" FROM "users" ORDER BY "email"',
          )
        ).rows,
    );

  let runs = 0;

  const run = async (
    argv: string[],
    production: string,
    {
      reference = urlOf(development),
      prompt = scripted([]).prompt,
    }: { reference?: string; prompt?: TerminalPrompt } = {},
  ) => {
    runs += 1;
    const envFile = join(dir, `production-${runs}.env`);
    const devEnvFile = join(dir, `development-${runs}.env`);

    writeFileSync(envFile, `DATABASE_URL=${production}\n`);
    writeFileSync(devEnvFile, `DATABASE_URL=${reference}\n`);

    const lines: string[] = [];
    const statements: string[] = [];
    const code = await runProductionAdminBootstrap(
      [...argv, '--env-file', envFile, '--dev-env-file', devEnvFile],
      {
        repoRoot: dir,
        env: {},
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        prompt,
        onStatement: (sql) => statements.push(sql),
      },
    );
    const output = lines.join('\n');

    outputs.push(output);

    return { code, output, statements };
  };

  const check = async (database: string) => {
    const result = await run(['--check'], urlOf(database));

    expect(result.code).toBe(EXIT_ADMIN_OK);

    return tokenOf(result.output);
  };

  beforeAll(async () => {
    const target = new URL(ADMIN_URL);

    if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
      throw new Error(
        `bootstrap-admin-production.db-spec solo corre contra un PostgreSQL local y DATABASE_URL apunta a ${target.hostname}`,
      );

    host = target.hostname;
    port = Number(target.port || 5432);
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER}') THEN
           CREATE ROLE ${OWNER} LOGIN PASSWORD '${PASSWORD}';
         END IF;
       END $$`,
    );
    dir = mkdtempSync(join(tmpdir(), 'rc-ab-db-'));
    development = await createDatabase('dev', false);
  });

  // Despues de CADA caso (bien, mal o a medias) no queda ninguna conexion del
  // comando abierta, ni a produccion ni a desarrollo.
  afterEach(async () => {
    const closed = await waitFor(
      async () =>
        (
          await admin.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1',
            [ADMIN_BOOTSTRAP_APPLICATION_NAME],
          )
        ).rows[0].n === 0,
    );

    expect(closed).toBe(true);
  });

  afterAll(async () => {
    for (const database of databases)
      await admin
        ?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => undefined);
    await admin?.query(`DROP ROLE IF EXISTS ${OWNER}`).catch(() => undefined);
    await admin?.end();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('--check: solo lee, no pregunta nada y da un token', async () => {
    const database = await createDatabase('check');
    const { prompt, asked } = scripted(ANSWERS);
    const { code, output, statements } = await run(
      ['--check'],
      urlOf(database),
      { prompt },
    );

    expect(code).toBe(EXIT_ADMIN_OK);
    expect(output).toContain('inspection (--check), changes nothing');
    expect(output).toContain(
      'vs development:    same server, another database',
    );
    expect(output).toContain(
      'Accounts:          0 user(s), 0 administrator(s)',
    );
    expect(output).toMatch(
      /npm run bootstrap:admin:production -- --execute --confirm rc_ab_check_[0-9a-f]{8}-admin-[0-9a-f]{12}/,
    );
    expect(statements.length).toBeGreaterThan(0);
    expect(writesOf(statements)).toEqual([]);
    expect(statements).toContain('START TRANSACTION READ ONLY');
    expect(asked).toEqual([]);
    expect(await usersOf(database)).toEqual([]);
  });

  it('--execute: crea exactamente un administrador, en una transaccion y con una sola escritura', async () => {
    const database = await createDatabase('create');
    const token = await check(database);
    const { prompt, asked } = scripted(ANSWERS);
    const { code, output, statements } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      { prompt },
    );

    expect(code).toBe(EXIT_ADMIN_OK);
    expect(asked).toEqual([
      '  Email: ',
      '  Full name: ',
      expect.stringMatching(/^ {2}Password \(not shown; 10-50 characters/),
      '  Password again: ',
    ]);
    expect(output).toContain('Committed.');
    expect(output).toContain(
      'Verification: 1 administrator(s); first.admin@example.net is active, has only the role admin and its password is stored as a bcrypt hash.',
    );

    const users = await usersOf(database);

    expect(
      users.map((user) => ({ ...user, password: user.password.length > 0 })),
    ).toEqual([
      {
        email: 'first.admin@example.net',
        fullName: 'Primer Administrador',
        roles: ['admin'],
        isActive: true,
        tokenVersion: 0,
        password: true,
      },
    ]);
    // El mismo hash que `POST /auth/register`, y vale para el login, que usa
    // bcrypt con la contrasena tal cual.
    expect(users[0].password).toMatch(/^\$2[aby]\$10\$/);
    expect(await bcrypt.compare(ADMIN_PASSWORD, users[0].password)).toBe(true);

    const writes = writesOf(statements);

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^INSERT INTO "users"/);
    expect(statements).toEqual(
      expect.arrayContaining([
        'START TRANSACTION',
        'SELECT pg_advisory_xact_lock($1, $2)',
        'COMMIT',
      ]),
    );
    expect(output).not.toContain(ADMIN_PASSWORD);

    // Repetirlo no hace nada: ya hay un administrador.
    const again = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      {
        prompt: scripted(ANSWERS).prompt,
      },
    );

    expect(again.code).toBe(EXIT_ADMIN_EXISTS);
    expect(again.output).toMatch(/There is already an administrator/);
    expect(writesOf(again.statements)).toEqual([]);
    expect(await usersOf(database)).toHaveLength(1);
  });

  it('confirmacion incorrecta o de otra base: no pregunta ni crea nada', async () => {
    const first = await createDatabase('token_a');
    const second = await createDatabase('token_b');
    const tokenOfFirst = await check(first);

    for (const token of ['neondb-admin-000000000000', tokenOfFirst]) {
      const { prompt, asked } = scripted(ANSWERS);
      const { code, output, statements } = await run(
        ['--execute', '--confirm', token],
        urlOf(second),
        { prompt },
      );

      expect(code).toBe(EXIT_ADMIN_REFUSED);
      expect(output).toMatch(/The confirmation does not match this database/);
      expect(asked).toEqual([]);
      expect(writesOf(statements)).toEqual([]);
    }

    expect(await usersOf(second)).toEqual([]);
  });

  it('una cuenta nueva entre --check y --execute: el token deja de valer', async () => {
    const database = await createDatabase('changed');
    const token = await check(database);

    await onDatabase(database, (client) =>
      client.query(
        `INSERT INTO "users" ("email", "password", "fullName", "roles") VALUES ($1, $2, 'Tecnico', '{technician}')`,
        ['tech@example.net', hashPassword('Tech-Pass-123')],
      ),
    );

    const { prompt, asked } = scripted(ANSWERS);
    const { code } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      {
        prompt,
      },
    );

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(asked).toEqual([]);
    expect((await usersOf(database)).map(({ email }) => email)).toEqual([
      'tech@example.net',
    ]);
  });

  it('el email ya es de una cuenta que no es administrador: no la toca ni crea otra', async () => {
    const database = await createDatabase('taken');

    await onDatabase(database, (client) =>
      client.query(
        `INSERT INTO "users" ("email", "password", "fullName", "roles") VALUES ($1, $2, 'Tecnico', '{technician}')`,
        ['first.admin@example.net', hashPassword('Tech-Pass-123')],
      ),
    );

    const before = await usersOf(database);
    const token = await check(database);
    const { code, output, statements } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      { prompt: scripted(ANSWERS).prompt },
    );

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toMatch(
      /already belongs to an account that is not an administrator/,
    );
    expect(output).toContain('Not committed');
    expect(writesOf(statements)).toEqual([]);
    expect(await usersOf(database)).toEqual(before);
  });

  it('con 10 caracteres justos crea el administrador, y la comprobacion del login la acepta', async () => {
    const database = await createDatabase('ten');
    const token = await check(database);

    expect(TEN_CHARACTER_PASSWORD).toHaveLength(10);

    const { code, output } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      {
        prompt: scripted([
          ...ANSWERS.slice(0, 2),
          TEN_CHARACTER_PASSWORD,
          TEN_CHARACTER_PASSWORD,
        ]).prompt,
      },
    );

    expect(code).toBe(EXIT_ADMIN_OK);
    expect(output).toContain('Committed.');
    expect(output).not.toContain(TEN_CHARACTER_PASSWORD);

    const users = await usersOf(database);

    expect(users).toHaveLength(1);
    expect(users[0].roles).toEqual(['admin']);
    // `verifyPassword` es lo que compara `POST /auth/login`.
    expect(
      await verifyPassword(TEN_CHARACTER_PASSWORD, users[0].password),
    ).toBe(true);
    expect(
      await verifyPassword(
        TEN_CHARACTER_PASSWORD.slice(0, 9),
        users[0].password,
      ),
    ).toBe(false);
  });

  it('contrasenas distintas, corta, invalida o Ctrl+C: nada; y el mismo token sigue sirviendo', async () => {
    const database = await createDatabase('answers');
    const token = await check(database);

    for (const answers of [
      [...ANSWERS.slice(0, 3), `${ADMIN_PASSWORD}x`],
      // 9 caracteres: uno menos que el minimo.
      [...ANSWERS.slice(0, 2), 'Short-Pa1', 'Short-Pa1'],
      [...ANSWERS.slice(0, 2), 'all-lower-case-123', 'all-lower-case-123'],
      ['not-an-email', ...ANSWERS.slice(1)],
      ANSWERS.slice(0, 2),
    ]) {
      const { code, output, statements } = await run(
        ['--execute', '--confirm', token],
        urlOf(database),
        { prompt: scripted(answers).prompt },
      );

      expect(code).toBe(EXIT_ADMIN_REFUSED);
      expect(output).not.toMatch(/Committed|Creating/);
      expect(writesOf(statements)).toEqual([]);
      for (const answer of answers.slice(2))
        expect(output).not.toContain(answer);
    }

    expect(await usersOf(database)).toEqual([]);

    const { code } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      {
        prompt: scripted(ANSWERS).prompt,
      },
    );

    expect(code).toBe(EXIT_ADMIN_OK);
    expect(await usersOf(database)).toHaveLength(1);
  });

  it('sin esquema, o con otro: se detiene, no crea ninguna tabla y no propone arrancar un backend', async () => {
    const empty = await createDatabase('empty', false);
    const missing = await run(['--check'], urlOf(empty));

    expect(missing.code).toBe(EXIT_ADMIN_REFUSED);
    expect(missing.output).toMatch(
      /There is no "users" table in "public": the production schema has not been created. That is npm run db:bootstrap:production/,
    );
    expect(missing.output).not.toMatch(/start:dev/);
    expect(writesOf(missing.statements)).toEqual([]);
    expect(
      await onDatabase(
        empty,
        async (client) =>
          (
            await client.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'",
            )
          ).rows[0].n,
      ),
    ).toBe(0);

    const old = await createDatabase('old_schema');

    await onDatabase(old, (client) =>
      client.query('ALTER TABLE "users" DROP COLUMN "tokenVersion"'),
    );

    const lacking = await run(['--check'], urlOf(old));

    expect(lacking.code).toBe(EXIT_ADMIN_REFUSED);
    expect(lacking.output).toMatch(/The "users" table lacks tokenVersion/);
  });

  it('desarrollo igual a produccion por otro camino: lo detecta la identidad del servidor', async () => {
    const database = await createDatabase('alias');
    const sockets = new Set<Socket>();
    const alias = createServer((client) => {
      const upstream = connect(port, host);

      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
      }

      client.pipe(upstream).pipe(client);
    });

    await new Promise<void>((resolve) => alias.listen(0, host, resolve));

    try {
      const { code, output, statements } = await run(
        ['--check'],
        urlOf(database),
        { reference: urlOf(database, (alias.address() as AddressInfo).port) },
      );

      expect(code).toBe(EXIT_ADMIN_REFUSED);
      expect(output).toContain('vs development:    THE SAME DATABASE');
      expect(writesOf(statements)).toEqual([]);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => alias.close(resolve));
    }
  });

  it('dos ejecuciones a la vez, pasadas las comprobaciones: un solo administrador', async () => {
    const database = await createDatabase('race');
    const token = await check(database);
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));

    // Las dos llegan a la primera pregunta (token ya comprobado) antes de seguir.
    const gated = (email: string): TerminalPrompt => {
      const { prompt } = scripted([email, ...ANSWERS.slice(1)]);
      let first = true;

      return {
        ask: async (question) => {
          if (first) {
            first = false;
            arrived += 1;
            if (arrived === 2) release();
            await barrier;
          }

          return prompt.ask(question);
        },
        askSecret: (question) => prompt.askSecret(question),
      };
    };

    const results = await Promise.all(
      ['one@example.net', 'two@example.net'].map((email) =>
        run(['--execute', '--confirm', token], urlOf(database), {
          prompt: gated(email),
        }),
      ),
    );

    expect(results.map(({ code }) => code).sort()).toEqual([
      EXIT_ADMIN_OK,
      EXIT_ADMIN_REFUSED,
    ]);
    expect(
      results.find(({ code }) => code === EXIT_ADMIN_REFUSED)?.output,
    ).toMatch(/has 1 account\(s\) now, not 0 as during the checks/);

    const users = await usersOf(database);

    expect(users).toHaveLength(1);
    expect(users[0].roles).toEqual(['admin']);
  });

  it('un error dentro de la transaccion: no queda nada', async () => {
    const database = await createDatabase('failure');

    await onDatabase(database, (client) =>
      client.query(
        `CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
         CREATE TRIGGER fail_insert BEFORE INSERT ON "users" FOR EACH ROW EXECUTE FUNCTION fail_insert();`,
      ),
    );

    const token = await check(database);
    const { code, output } = await run(
      ['--execute', '--confirm', token],
      urlOf(database),
      { prompt: scripted(ANSWERS).prompt },
    );

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toContain(
      'Not committed: PostgreSQL discarded the transaction, so nothing was created.',
    );
    expect(output).toMatch(/simulated failure/);
    expect(output).not.toContain(ADMIN_PASSWORD);
    expect(await usersOf(database)).toEqual([]);
  });

  it('el comando de verdad: --check funciona, y --execute no lee la contrasena de una tuberia', async () => {
    const database = await createDatabase('spawn');
    const envFile = join(dir, 'spawn-production.env');
    const devEnvFile = join(dir, 'spawn-development.env');
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name !== 'DATABASE_URL' && !name.startsWith('PG'),
      ),
    );

    writeFileSync(envFile, `DATABASE_URL=${urlOf(database)}\n`);
    writeFileSync(devEnvFile, `DATABASE_URL=${urlOf(development)}\n`);

    const spawn = (args: string[], env: NodeJS.ProcessEnv) => {
      const result = spawnSync(
        process.execPath,
        [
          '-r',
          'tsconfig-paths/register',
          '-r',
          'reflect-metadata',
          '-r',
          'ts-node/register/transpile-only',
          'scripts/bootstrap-admin-production.ts',
          ...args,
          '--env-file',
          envFile,
          '--dev-env-file',
          devEnvFile,
        ],
        {
          cwd: REPO_ROOT,
          env,
          encoding: 'utf8',
          timeout: 50_000,
          // Lo que alguien intentaria con `echo ... |`: no se lee.
          input: ANSWERS.join('\n') + '\n',
        },
      );

      outputs.push(result.stdout + result.stderr);

      return result;
    };

    const checked = spawn(['--check'], clean);

    expect(checked.status).toBe(EXIT_ADMIN_OK);

    const piped = spawn(
      ['--execute', '--confirm', tokenOf(checked.stdout)],
      clean,
    );

    expect(piped.status).toBe(EXIT_ADMIN_REFUSED);
    expect(piped.stderr).toMatch(/not an interactive terminal/);
    expect(await usersOf(database)).toEqual([]);

    // Una DATABASE_URL en el entorno (como la de `npm run test:db`) lo detiene.
    const ambient = spawn(['--check'], { ...clean, DATABASE_URL: ADMIN_URL });

    expect(ambient.status).toBe(EXIT_ADMIN_REFUSED);
    expect(ambient.stderr).toMatch(
      /already has DATABASE_URL in its environment/,
    );
  });

  it('ninguna salida contiene la contrasena de la base o del administrador, el usuario, el host ni una URL', () => {
    const all = outputs.join('\n');

    expect(outputs.length).toBeGreaterThan(20);
    for (const secret of [
      PASSWORD,
      ADMIN_PASSWORD,
      TEN_CHARACTER_PASSWORD,
      OWNER,
      `${host}:${port}`,
      'postgresql://',
    ])
      expect(all).not.toContain(secret);
    expect(all).not.toMatch(new RegExp(`\\b${host.replace(/\./g, '\\.')}\\b`));
  });
});
