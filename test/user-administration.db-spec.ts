import { JwtService } from '@nestjs/jwt';
import { randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { verifyPassword } from '../src/auth/password';
import { AdministeredUserResponse } from '../src/auth/users/administered-user';
import { UserListResponse } from '../src/auth/users/dto/user-list-response.dto';
import {
  RevocationApp,
  startRevocationApp,
  Technician,
} from './support/revocation-app';

/**
 * Administracion de usuarios por HTTP, con los modulos de produccion y
 * PostgreSQL real (esquema temporal): el listado, el alta de un tecnico y su
 * recorrido entero hasta la reactivacion.
 *
 * La revocacion en si (sockets, sesiones, carreras) esta en
 * `technician-revocation.db-spec.ts`.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

const PASSWORD = 'Abc12345';

describe('administracion de usuarios (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  let queries: string[] = [];

  beforeAll(async () => {
    rc = await startRevocationApp({ onQuery: (sql) => queries.push(sql) });
  });

  // Cada prueba ve solo sus cuentas. `admin` es siempre la primera.
  beforeEach(async () => {
    await rc.dataSource.query(
      `TRUNCATE "${rc.schema}"."users" RESTART IDENTITY CASCADE`,
    );
    admin = await rc.seedTechnician([ValidRoles.admin]);
    await rc.dataSource
      .getRepository(User)
      .update(
        { id: admin.user.id },
        { fullName: 'Admin Raiz', email: 'raiz@acme.com' },
      );
  });

  afterAll(() => rc?.close());

  const users = () => rc.dataSource.getRepository(User);

  const as = (pending: request.Test, token: string) =>
    pending.set('Authorization', `Bearer ${token}`);

  const list = (query = '', token = admin.token) =>
    as(request(rc.http).get(`/auth/users${query}`), token);

  const page = async (query = ''): Promise<UserListResponse> => {
    const response = await list(query).expect(200);

    return response.body as UserListResponse;
  };

  const names = async (query: string): Promise<string[]> =>
    (await page(query)).items.map(({ fullName }) => fullName);

  const seed = (accounts: Partial<User>[]) =>
    users().save(
      accounts.map((account) =>
        users().create({
          email: `${randomUUID()}@acme.com`,
          password: 'hash-que-no-debe-salir',
          fullName: 'Alguien',
          roles: [ValidRoles.tecnico],
          ...account,
        }),
      ),
    );

  const register = (body: object, token = admin.token) =>
    as(request(rc.http).post('/auth/register'), token).send(body);

  const login = (email: string, password = PASSWORD) =>
    request(rc.http)
      .post('/auth/login')
      .set(
        'X-Forwarded-For',
        `198.20.${randomInt(0, 256)}.${randomInt(0, 256)}`,
      )
      .send({ email, password });

  // ---------------------------------------------------------------------------

  describe('GET /auth/users', () => {
    it('solo un admin: 403 para los demas roles, 401 sin identidad de usuario', async () => {
      for (const role of [
        ValidRoles.tecnico,
        ValidRoles.sales,
        ValidRoles.user,
      ])
        await list('', (await rc.seedTechnician([role])).token).expect(403);

      const both = await rc.seedTechnician([
        ValidRoles.tecnico,
        ValidRoles.admin,
      ]);
      await list('', both.token).expect(200);

      const tablet = await rc.enrollDevice();
      await list('', tablet.token).expect(401);
      await request(rc.http).get('/auth/users').expect(401);

      // Un rol escrito en el token no cuenta: se lee de PostgreSQL.
      const technician = await rc.seedTechnician();
      const forged = new JwtService({
        secret: process.env.JWT_SECRET_KEY,
      }).sign({ id: technician.user.id, roles: ['admin'] });
      await list('', forged).expect(403);
      // Ni una query invalida dice nada distinto a quien no puede entrar.
      await list('?page=x', technician.token).expect(403);
    });

    it('un admin desactivado deja de poder consultar', async () => {
      const other = await rc.seedTechnician([ValidRoles.admin]);
      await list('', other.token).expect(200);

      await as(
        request(rc.http).patch(`/auth/users/${other.user.id}`),
        admin.token,
      )
        .send({ isActive: false })
        .expect(200);

      await list('', other.token).expect(401);
    });

    it('cada cuenta con sus cinco campos, y ninguno mas', async () => {
      const [technician] = await seed([
        {
          email: 'ana@acme.com',
          fullName: 'Ana Torres',
          roles: [ValidRoles.tecnico, ValidRoles.sales],
          isActive: false,
        },
      ]);
      queries = [];

      const response = await list().expect(200);

      expect(response.body).toEqual({
        items: [
          {
            id: admin.user.id,
            email: 'raiz@acme.com',
            fullName: 'Admin Raiz',
            roles: ['admin'],
            isActive: true,
          },
          {
            id: technician.id,
            email: 'ana@acme.com',
            fullName: 'Ana Torres',
            roles: ['tecnico', 'sales'],
            isActive: false,
          },
        ],
        page: 1,
        limit: 20,
        total: 2,
        totalPages: 1,
      });
      expect(response.text).not.toMatch(/password|hash|token|version|_at/i);

      // Ni siquiera se leen: no es un filtro de la respuesta.
      // (La otra consulta a `users` es la de `@Auth()`.)
      const reads = queries.filter((sql) => sql.includes('"account"'));
      expect(reads).toHaveLength(2);
      for (const sql of reads) expect(sql).not.toMatch(/password|tokenVersion/);
    });

    it('pagina en PostgreSQL, sin huecos ni repeticiones, con nombres iguales', async () => {
      // 44 + el admin, y solo tres nombres distintos: el orden lo decide el id.
      await seed(
        Array.from({ length: 44 }, (_, index) => ({
          fullName: ['Ana', 'Beto', 'ana'][index % 3],
        })),
      );
      queries = [];

      const pages = [
        await page('?limit=20'),
        await page('?limit=20&page=2'),
        await page('?limit=20&page=3'),
      ];

      expect(pages.map(({ items }) => items.length)).toEqual([20, 20, 5]);
      for (const [index, current] of pages.entries())
        expect(current).toMatchObject({
          page: index + 1,
          limit: 20,
          total: 45,
          totalPages: 3,
        });

      const seen = pages.flatMap(({ items }) => items);
      expect(new Set(seen.map(({ id }) => id)).size).toBe(45);

      // "Ana" y "ana" son el mismo nombre: entre ellas manda el id.
      const expected = [...seen].sort((a, b) => {
        const [x, y] = [a, b].map(({ fullName }) => fullName.toLowerCase());
        return x === y ? (a.id < b.id ? -1 : 1) : x < y ? -1 : 1;
      });
      expect(seen).toEqual(expected);
      expect((await page('?limit=100')).items).toEqual(seen);

      expect(
        queries.filter((sql) => /LIMIT 20/.test(sql) && /ORDER BY/.test(sql)),
      ).toHaveLength(3);
    });

    it('mas alla de la ultima pagina: 200, vacia, con el total real', async () => {
      expect(await page('?page=9&limit=10')).toEqual({
        items: [],
        page: 9,
        limit: 10,
        total: 1,
        totalPages: 1,
      });
      expect(await page('?search=nadie')).toEqual({
        items: [],
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
      });
    });

    it('ordena por nombre sin mayusculas ni acentos', async () => {
      await seed(
        ['Zoe', 'álvaro', 'Ñandú', 'Óscar', 'beto', 'Nora'].map((fullName) => ({
          fullName,
        })),
      );

      expect(await names('')).toEqual([
        'Admin Raiz',
        'álvaro',
        'beto',
        'Ñandú',
        'Nora',
        'Óscar',
        'Zoe',
      ]);
    });

    it('filtra por rol, tambien en cuentas con varios', async () => {
      await seed([
        { fullName: 'Tec' },
        {
          fullName: 'Tec y ventas',
          roles: [ValidRoles.sales, ValidRoles.tecnico],
        },
        { fullName: 'Ventas', roles: [ValidRoles.sales] },
        { fullName: 'Usuario', roles: [ValidRoles.user] },
      ]);

      expect(await names('?role=tecnico')).toEqual(['Tec', 'Tec y ventas']);
      expect(await names('?role=sales')).toEqual(['Tec y ventas', 'Ventas']);
      expect(await names('?role=user')).toEqual(['Usuario']);
      expect(await names('?role=admin')).toEqual(['Admin Raiz']);
    });

    it('filtra por estado, y sin filtro devuelve los dos', async () => {
      await seed([
        { fullName: 'Activa' },
        { fullName: 'Baja', isActive: false },
      ]);

      expect(await names('?isActive=true')).toEqual(['Activa', 'Admin Raiz']);
      // `Boolean('false')` es true: aqui no.
      expect(await names('?isActive=false')).toEqual(['Baja']);
      expect(await names('')).toEqual(['Activa', 'Admin Raiz', 'Baja']);
    });

    it('busca en el nombre y en el email, sin mayusculas ni acentos', async () => {
      await seed([
        { fullName: 'José Núñez', email: 'jn@acme.com' },
        // La misma letra escrita como `e` + acento.
        { fullName: 'Jose\u0301 Paz', email: 'paz@otra.com' },
        { fullName: 'Marta', email: 'marta.jose@acme.com' },
        { fullName: 'Otra', email: 'otra@otra.com' },
      ]);

      const jose = ['José Núñez', 'Jose\u0301 Paz', 'Marta'];
      for (const text of ['jose', 'JOSÉ', ' José ', 'ose'])
        expect(await names(`?search=${encodeURIComponent(text)}`)).toEqual(
          jose,
        );
      expect(await names('?search=nunez')).toEqual(['José Núñez']);
      expect(await names('?search=%40OTRA.com')).toEqual([
        'Jose\u0301 Paz',
        'Otra',
      ]);
    });

    it('los comodines y las comillas son texto', async () => {
      await seed([
        { fullName: '100% Real', email: 'cien@acme.com' },
        { fullName: 'Guion_bajo', email: 'guion@acme.com' },
        { fullName: "O'Higgins \\ Cia", email: 'cia@acme.com' },
      ]);
      const search = (text: string) =>
        names(`?search=${encodeURIComponent(text)}`);

      expect(await search('%')).toEqual(['100% Real']);
      expect(await search('_')).toEqual(['Guion_bajo']);
      expect(await search('\\')).toEqual(["O'Higgins \\ Cia"]);
      expect(await search("o'hig")).toEqual(["O'Higgins \\ Cia"]);
      expect(await search("' OR 1=1 --")).toEqual([]);
      expect(await users().count()).toBe(4);
    });

    it('los filtros se combinan y el total es el filtrado', async () => {
      await seed([
        ...Array.from({ length: 5 }, (_, n) => ({ fullName: `Ana ${n}` })),
        { fullName: 'Ana de baja', isActive: false },
        { fullName: 'Ana de ventas', roles: [ValidRoles.sales] },
        { fullName: 'Beto' },
      ]);

      expect(
        await page('?search=ana&role=tecnico&isActive=true&limit=2&page=3'),
      ).toMatchObject({
        items: [{ fullName: 'Ana 4' }],
        page: 3,
        limit: 2,
        total: 5,
        totalPages: 3,
      });
    });

    it.each([
      'page=0',
      'page=-1',
      'page=1.5',
      'page=x',
      'page=',
      'page=10001',
      'limit=0',
      'limit=101',
      'limit=todos',
      'role=superadmin',
      'role=',
      'role=ADMIN',
      'role=tecnico&role=admin',
      'isActive=1',
      'isActive=si',
      'isActive=',
      'isActive=true&isActive=false',
      'search=',
      'search=%20%20',
      `search=${'a'.repeat(101)}`,
      'search=a&search=b',
      'search[x]=a',
      'search=a%00b',
      'sort=email',
      'email=ana@acme.com',
      'password=x',
      'tokenVersion=0',
    ])('400 con ?%s', async (query) => {
      const { body } = (await list(`?${query}`).expect(400)) as {
        body: { statusCode: number };
      };

      expect(body.statusCode).toBe(400);
    });

    it('la pagina y el total son de la misma foto, con altas a la vez', async () => {
      const inserting = Promise.all(
        Array.from({ length: 30 }, () => seed([{}])),
      );
      const reading = Promise.all(
        Array.from({ length: 30 }, () => page('?limit=100')),
      );

      for (const { items, total } of await reading)
        expect(items).toHaveLength(total);
      await inserting;
      expect((await page()).total).toBe(31);
    });
  });

  // ---------------------------------------------------------------------------

  describe('POST /auth/register', () => {
    const technician = (changes: object = {}) => ({
      email: 'tecnico@example.com',
      password: PASSWORD,
      fullName: 'Técnico de soporte',
      roles: ['tecnico'],
      ...changes,
    });

    it('un admin crea un tecnico activo, que entra y puede trabajar', async () => {
      const created = await register(technician()).expect(201);
      const { id } = created.body as { id: string };

      expect(created.body).toEqual({
        id,
        email: 'tecnico@example.com',
        fullName: 'Técnico de soporte',
        roles: ['tecnico'],
        isActive: true,
        created_at: expect.any(String) as string,
        updated_at: expect.any(String) as string,
        token: expect.any(String) as string,
      });
      expect(created.text).not.toContain(PASSWORD);
      expect(created.text).not.toMatch(/"password"|\$2[aby]\$|tokenVersion/);

      const row = await users().findOneOrFail({
        where: { id },
        select: { id: true, password: true },
      });
      expect(row.password).not.toContain(PASSWORD);
      expect(await verifyPassword(PASSWORD, row.password)).toBe(true);

      const entered = await login('tecnico@example.com').expect(200);
      const { token } = entered.body as { token: string };
      await as(request(rc.http).get('/devices'), token).expect(200);
      await as(request(rc.http).post('/devices'), token).send({}).expect(403);
      await list('', token).expect(403);
    });

    it('nadie mas crea cuentas', async () => {
      for (const role of [
        ValidRoles.tecnico,
        ValidRoles.sales,
        ValidRoles.user,
      ])
        await register(
          technician(),
          (await rc.seedTechnician([role])).token,
        ).expect(403);

      await register(technician(), (await rc.enrollDevice()).token).expect(401);
      await request(rc.http)
        .post('/auth/register')
        .send(technician())
        .expect(401);

      expect(await users().countBy({ email: 'tecnico@example.com' })).toBe(0);
    });

    it('roles: los cuatro conocidos, sin repetir; sin roles, uno que no abre nada', async () => {
      const rolesOf = async (email: string, roles?: unknown) => {
        const response = await register(technician({ email, roles })).expect(
          201,
        );

        return (response.body as AdministeredUserResponse).roles;
      };

      for (const role of Object.values(ValidRoles))
        expect(await rolesOf(`${role}@x.com`, [role])).toEqual([role]);
      expect(await rolesOf('dos@x.com', ['tecnico', 'tecnico'])).toEqual([
        'tecnico',
      ]);
      expect(await rolesOf('sin@x.com', undefined)).toEqual(['user']);
    });

    it('email repetido, tambien con otras mayusculas: 400 con su codigo, y la cuenta no cambia', async () => {
      await register(technician()).expect(201);

      for (const email of ['tecnico@example.com', 'Tecnico@Example.COM']) {
        const response = await register(
          technician({ email, fullName: 'Otro', roles: ['admin'] }),
        ).expect(400);

        expect(response.body).toMatchObject({
          statusCode: 400,
          code: 'USER_EMAIL_TAKEN',
        });
        expect(response.text).not.toMatch(/Key \(|constraint|UQ_/i);
      }

      expect(
        await users().findOneByOrFail({ email: 'tecnico@example.com' }),
      ).toMatchObject({ fullName: 'Técnico de soporte', roles: ['tecnico'] });
    });

    it('el email se guarda en minusculas, y asi lo devuelve', async () => {
      const response = await register(
        technician({ email: 'Ana.Torres@Example.com' }),
      ).expect(201);

      expect(response.body).toMatchObject({ email: 'ana.torres@example.com' });
      await login('ana.torres@example.com').expect(200);
      // El login compara exactamente: asi esta documentado.
      await login('Ana.Torres@Example.com').expect(401);
    });

    it.each([
      ['email sin dominio', { email: 'tecnico' }],
      ['email con espacios', { email: ' a@b.com ' }],
      ['sin email', { email: undefined }],
      ['contrasena corta', { password: 'Ab1' }],
      ['contrasena de 51', { password: 'Aa1'.padEnd(51, 'x') }],
      ['contrasena sin mayuscula', { password: 'abc12345' }],
      ['contrasena sin minuscula', { password: 'ABC12345' }],
      ['contrasena solo con letras', { password: 'Abcdefgh' }],
      ['sin nombre', { fullName: '' }],
      ['rol desconocido', { roles: ['superadmin'] }],
      ['roles vacio', { roles: [] }],
      ['roles que no es una lista', { roles: 'tecnico' }],
      ['con isActive', { isActive: false }],
      ['con id', { id: randomUUID() }],
      ['con tokenVersion', { tokenVersion: 5 }],
    ])('%s: 400, sin `code` y sin crear nada', async (_name, changes) => {
      const response = await register(technician(changes)).expect(400);

      expect(response.body).not.toHaveProperty('code');
      expect(response.text).not.toContain(PASSWORD);
      expect(await users().count()).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------

  it('de punta a punta: alta, entrada, baja, reactivacion y entrada nueva', async () => {
    const created = await register({
      email: 'tecnico@example.com',
      password: PASSWORD,
      fullName: 'Técnico de soporte',
      roles: ['tecnico'],
    }).expect(201);
    const { id, token: issuedAtCreation } = created.body as {
      id: string;
      token: string;
    };
    const patch = (isActive: boolean) =>
      as(request(rc.http).patch(`/auth/users/${id}`), admin.token)
        .send({ isActive })
        .expect(200);
    const check = (token: string) =>
      as(request(rc.http).get('/auth/check-status'), token);

    const first = await login('tecnico@example.com').expect(200);
    const { token } = first.body as { token: string };
    const socket = rc.connectTechnician(token);
    expect(await socket.outcome).toEqual({ connected: true });

    await patch(false);

    expect(await socket.disconnected).toBe('io server disconnect');
    for (const old of [token, issuedAtCreation]) await check(old).expect(401);
    await login('tecnico@example.com').expect(401);
    expect(await names('?isActive=false')).toEqual(['Técnico de soporte']);

    await patch(true);

    for (const old of [token, issuedAtCreation]) await check(old).expect(401);
    expect(await rc.connectTechnician(token).outcome).toMatchObject({
      connected: false,
    });
    const again = await login('tecnico@example.com').expect(200);
    await check((again.body as { token: string }).token).expect(200);
    expect(await names('?role=tecnico&isActive=true')).toEqual([
      'Técnico de soporte',
    ]);
  });
});
