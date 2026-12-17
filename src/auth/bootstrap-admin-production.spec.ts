import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TerminalPrompt } from '../common/terminal-prompt';
import {
  DatabaseTarget,
  parseDatabaseTarget,
} from '../database/schema-bootstrap/schema-bootstrap.target';
import { ServerIdentity } from '../database/schema-bootstrap/schema-bootstrap.database';
import {
  adminConfirmationToken,
  AdminBootstrapError,
  EXIT_ADMIN_REFUSED,
  parseAdminBootstrapArguments,
  PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH,
  runProductionAdminBootstrap,
  UsersState,
  validateProductionAdminCredentials,
} from './bootstrap-admin-production';
import { LoginUserDto } from './dto/login_user.dto';
import { hashPassword, verifyPassword } from './password';

/**
 * Lo que `npm run bootstrap:admin:production` rechaza ANTES de conectar con
 * ninguna base. Lo que hace contra PostgreSQL esta en
 * test/bootstrap-admin-production.db-spec.ts.
 */
const PASSWORD = 'Db-Password-7Hq2';
const PRODUCTION = `postgresql://app_owner:${PASSWORD}@ep-quiet-sky-a1b2c3d4-pooler.c-2.us-east-1.aws.neon.tech/neondb?sslmode=verify-full`;
const DEVELOPMENT = `postgresql://dev_owner:${PASSWORD}x@ep-other-dev-z9y8x7w6.c-2.us-east-1.aws.neon.tech/neondb?sslmode=verify-full`;

describe('parseAdminBootstrapArguments', () => {
  const root = join(tmpdir(), 'repo');

  it('por defecto, .env.production y .env de la raiz del repositorio', () => {
    expect(parseAdminBootstrapArguments(['--check'], root)).toEqual({
      mode: 'check',
      confirm: null,
      envFile: join(root, '.env.production'),
      devEnvFile: join(root, '.env'),
    });
  });

  it('exactamente un modo, y --confirm solo con --execute', () => {
    expect(() => parseAdminBootstrapArguments([], root)).toThrow(
      /exactly one of --check or --execute/,
    );
    expect(() =>
      parseAdminBootstrapArguments(['--check', '--execute'], root),
    ).toThrow(/exactly one/);
    expect(() =>
      parseAdminBootstrapArguments(['--check', '--confirm', 'x'], root),
    ).toThrow(/--confirm only goes with --execute/);
    expect(() =>
      parseAdminBootstrapArguments(['--execute', '--confirm'], root),
    ).toThrow(/--confirm needs a value/);
  });

  it('no admite el email ni la contrasena como argumento, y no los repite', () => {
    for (const argv of [
      ['--check', 'Secret-In-Argv-123'],
      ['--check', '--password', 'Secret-In-Argv-123'],
      ['--check', '--email', 'admin@example.net'],
    ]) {
      let message = '';

      try {
        parseAdminBootstrapArguments(argv, root);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toMatch(/^Unknown argument/);
      expect(message).not.toContain('Secret-In-Argv-123');
      expect(message).not.toContain('admin@example.net');
    }
  });
});

describe('validateProductionAdminCredentials', () => {
  const raw = {
    email: '  Admin@Example.NET ',
    fullName: '  Primer Administrador ',
    password: 'Long-Enough-Pass1',
  };

  it('valida y normaliza como el alta de desarrollo', () => {
    expect(validateProductionAdminCredentials(raw, raw.password)).toEqual({
      email: 'admin@example.net',
      fullName: 'Primer Administrador',
      password: raw.password,
    });
  });

  it('las dos contrasenas tienen que coincidir', () => {
    expect(() =>
      validateProductionAdminCredentials(raw, `${raw.password}x`),
    ).toThrow('The two passwords are different.');
  });

  it('en produccion, 10 caracteres como minimo, aunque el DTO admita 6: 9 no, 10 si', () => {
    expect(PRODUCTION_ADMIN_PASSWORD_MIN_LENGTH).toBe(10);

    const nine = 'Short-Pa1';

    expect(nine).toHaveLength(9);
    expect(() =>
      validateProductionAdminCredentials({ ...raw, password: nine }, nine),
    ).toThrow(
      new AdminBootstrapError(
        'The password has fewer than 10 characters, the minimum in production.',
      ),
    );

    // 10 justos, y 11, que hasta ahora se rechazaba.
    for (const password of ['Exact-Pa10', 'Short-Pass1']) {
      expect(password.length).toBeGreaterThanOrEqual(10);
      expect(
        validateProductionAdminCredentials({ ...raw, password }, password)
          .password,
      ).toBe(password);
    }
  });

  it('con 10 caracteres siguen valiendo la mayuscula, la minuscula y el numero o simbolo', () => {
    for (const password of ['abcdefgh-1', 'ABCDEFGH-1', 'Abcdefghij']) {
      expect(password).toHaveLength(10);
      expect(() =>
        validateProductionAdminCredentials({ ...raw, password }, password),
      ).toThrow(AdminBootstrapError);
    }

    // Basta un numero o un simbolo.
    for (const password of ['Abcdefghi1', 'Abcdefghi!']) {
      expect(password).toHaveLength(10);
      expect(
        validateProductionAdminCredentials({ ...raw, password }, password)
          .password,
      ).toBe(password);
    }
  });

  it('una contrasena de 10 caracteres que acepta el comando tambien la acepta POST /auth/login', async () => {
    const password = 'Exact-Pa10';
    const { email } = validateProductionAdminCredentials(
      { ...raw, password },
      password,
    );

    // Las opciones del ValidationPipe de configureHttpApp.
    expect(
      validateSync(plainToInstance(LoginUserDto, { email, password }), {
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    ).toEqual([]);
    expect(await verifyPassword(password, hashPassword(password))).toBe(true);
  });

  it('las reglas del DTO siguen valiendo, y ningun mensaje lleva la contrasena ni el email', () => {
    for (const credentials of [
      { ...raw, password: 'all-lower-case-1' },
      { ...raw, password: 'X'.repeat(51) + 'a1' },
      { ...raw, email: 'not-an-email' },
      { ...raw, fullName: '   ' },
    ]) {
      let error: unknown;

      try {
        validateProductionAdminCredentials(credentials, credentials.password);
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(AdminBootstrapError);
      expect((error as Error).message).not.toContain(credentials.password);
      expect((error as Error).message).not.toContain('not-an-email');
    }
  });
});

describe('adminConfirmationToken', () => {
  const target: DatabaseTarget = parseDatabaseTarget(PRODUCTION, 'production');
  const identity: ServerIdentity = {
    database: 'neondb',
    databaseOid: '16389',
    schema: 'public',
    serverVersion: '18.7',
    inRecovery: false,
    canCreate: true,
    systemIdentifier: '7400000000000000001',
    neonTimeline: 'aaaabbbbccccdddd',
  };
  const state: UsersState = {
    table: 'users',
    exists: true,
    missingColumns: [],
    canInsert: true,
    users: 0,
    administrators: 0,
  };

  it('nombra la base y cambia si cambian la base o sus cuentas', () => {
    const token = adminConfirmationToken(target, identity, state);

    expect(token).toMatch(/^neondb-admin-[0-9a-f]{12}$/);
    expect(adminConfirmationToken(target, identity, state)).toBe(token);
    expect(
      adminConfirmationToken(target, identity, { ...state, users: 1 }),
    ).not.toBe(token);
    expect(
      adminConfirmationToken(
        target,
        { ...identity, databaseOid: '16390' },
        state,
      ),
    ).not.toBe(token);
    expect(
      adminConfirmationToken(
        target,
        { ...identity, neonTimeline: 'eeeeffff00001111' },
        state,
      ),
    ).not.toBe(token);
  });
});

describe('runProductionAdminBootstrap antes de conectar', () => {
  let dir: string;
  const prompt: TerminalPrompt = {
    ask: () => Promise.reject(new Error('no deberia preguntar')),
    askSecret: () => Promise.reject(new Error('no deberia preguntar')),
  };

  const run = async (
    argv: string[],
    {
      env = {},
      withPrompt = true,
    }: { env?: Record<string, string>; withPrompt?: boolean } = {},
  ) => {
    const lines: string[] = [];
    const code = await runProductionAdminBootstrap(argv, {
      repoRoot: dir,
      env,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      prompt: withPrompt ? prompt : null,
    });

    return { code, output: lines.join('\n') };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rc-admin-'));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('--execute sin --confirm: se detiene sin leer ningun fichero', async () => {
    const { code, output } = await run(['--execute']);

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toMatch(/--execute needs --confirm <token>/);
  });

  it('--execute sin un terminal interactivo: se detiene sin leer ningun fichero', async () => {
    const { code, output } = await run(['--execute', '--confirm', 'x'], {
      withPrompt: false,
    });

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toMatch(/not an interactive terminal/);
    expect(output).toMatch(
      /never read from a pipe, a file, an argument or the environment/,
    );
  });

  it('con DATABASE_URL o PG* en el proceso: se detiene', async () => {
    for (const name of ['DATABASE_URL', 'PGHOST', 'PGPASSWORD']) {
      const { code, output } = await run(['--check'], {
        env: { [name]: 'x' },
      });

      expect(code).toBe(EXIT_ADMIN_REFUSED);
      expect(output).toContain(`already has ${name} in its environment`);
    }
  });

  it('sin .env.production: se detiene, y nunca usa el .env de desarrollo en su lugar', async () => {
    writeFileSync(join(dir, '.env'), `DATABASE_URL=${DEVELOPMENT}\n`);

    const { code, output } = await run(['--check']);

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toContain(
      `The production file does not exist: ${join(dir, '.env.production')}`,
    );
  });

  it('las dos apuntan a la misma base: se detiene, sin imprimir la conexion', async () => {
    writeFileSync(join(dir, '.env.production'), `DATABASE_URL=${PRODUCTION}\n`);
    writeFileSync(
      join(dir, '.env'),
      `DATABASE_URL=${PRODUCTION.replace('-pooler', '')}\n`,
    );

    const { code, output } = await run(['--check']);

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toMatch(/point to the same database/);
    for (const secret of [
      PASSWORD,
      'app_owner',
      'ep-quiet-sky',
      'postgresql://',
    ])
      expect(output).not.toContain(secret);
  });

  it('una produccion sin TLS validado: se detiene sin conectar', async () => {
    writeFileSync(
      join(dir, '.env.production'),
      `DATABASE_URL=${PRODUCTION.replace('?sslmode=verify-full', '')}\n`,
    );
    writeFileSync(join(dir, '.env'), `DATABASE_URL=${DEVELOPMENT}\n`);

    const { code, output } = await run(['--check']);

    expect(code).toBe(EXIT_ADMIN_REFUSED);
    expect(output).toMatch(/does not meet the production TLS rule/);
    expect(output).not.toContain(PASSWORD);
  });
});
