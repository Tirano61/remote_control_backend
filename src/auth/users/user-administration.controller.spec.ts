import {
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'crypto';
import { Server } from 'http';
import * as request from 'supertest';
import { AUTH_RATE_LIMITED } from '../../common/client-rate-limit';
import { configureHttpApp } from '../../config/http-app.config';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import {
  USER_PASSWORD_CHANGE_RATE_LIMIT,
  UserAdministrationController,
} from './user-administration.controller';
import {
  USER_NOT_FOUND,
  UserNotFoundException,
} from './user-administration.errors';
import { UserAdministrationService } from './user-administration.service';
import { UserListService } from './user-list.service';

/**
 * Contrato HTTP de `PATCH /auth/users/:id`, `PATCH /auth/users/:id/password` y
 * `DELETE /auth/users/:id`:
 * quien puede llamarlos y que body aceptan. Mismo enfoque que
 * `auth.controller.spec.ts`: el JWT se sustituye por un guard que traduce un
 * bearer conocido a un usuario, y el guard de roles y el limite de intentos son
 * los reales, con la configuracion HTTP de `main.ts`.
 */

const buildUser = (roles: ValidRoles[]): User =>
  ({
    id: randomUUID(),
    email: `${randomUUID()}@acme.com`,
    fullName: `Usuario ${roles.join(',')}`,
    isActive: true,
    roles,
    tokenVersion: 0,
  }) as User;

const admin = buildUser([ValidRoles.admin]);
const technician = buildUser([ValidRoles.tecnico]);
const plainUser = buildUser([ValidRoles.user]);
const sales = buildUser([ValidRoles.sales]);

const tokens: Record<string, User> = {
  'admin-token': admin,
  'tecnico-token': technician,
  'user-token': plainUser,
  'sales-token': sales,
};

class FakeUserAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string>; user?: User }>();

    const user =
      tokens[(req.headers.authorization ?? '').replace('Bearer ', '')];

    if (!user) throw new UnauthorizedException('Token not valid');

    req.user = user;

    return true;
  }
}

describe('UserAdministrationController (HTTP)', () => {
  let app: NestExpressApplication;
  let server: Server;
  const update = jest.fn();
  const findUsers = jest.fn();
  const changePassword = jest.fn();
  const remove = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [UserAdministrationController],
      providers: [
        {
          provide: UserAdministrationService,
          useValue: { update, changePassword, remove },
        },
        { provide: UserListService, useValue: { findUsers } },
      ],
    })
      .overrideGuard(AuthGuard())
      .useClass(FakeUserAuthGuard)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();

    // La misma configuracion que `main.ts`: `ValidationPipe` global y
    // `X-Forwarded-For` creido solo por loopback, que es como se conecta
    // supertest.
    configureHttpApp(app, []);

    await app.init();

    server = app.getHttpServer();
  });

  beforeEach(() => {
    findUsers.mockReset();
    findUsers.mockResolvedValue({ items: [] });
    update.mockReset();
    update.mockImplementation((id: string, dto: { isActive: boolean }) =>
      Promise.resolve({ id, isActive: dto.isActive }),
    );
    changePassword.mockReset();
    changePassword.mockResolvedValue(undefined);
    remove.mockReset();
    remove.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await app.close();
  });

  const patch = (id: string, token: string | null, body: unknown) => {
    const call = request(server).patch(`/auth/users/${id}`);

    if (token) call.set('Authorization', `Bearer ${token}`);

    return call.send(body as object);
  };

  describe('GET /auth/users', () => {
    const list = (token: string | null, query = '') => {
      const call = request(server).get(`/auth/users${query}`);

      return token ? call.set('Authorization', `Bearer ${token}`) : call;
    };

    it('solo un admin', async () => {
      await list(null).expect(401);
      for (const token of ['tecnico-token', 'user-token', 'sales-token'])
        await list(token).expect(403);

      expect(findUsers).not.toHaveBeenCalled();
      await list('admin-token').expect(200, { items: [] });
      expect(findUsers).toHaveBeenCalledWith({});
    });

    it('el servicio recibe los filtros ya convertidos', async () => {
      await list(
        'admin-token',
        '?page=2&limit=50&role=tecnico&isActive=false&search=%20Ana%20',
      ).expect(200);

      expect(findUsers).toHaveBeenCalledWith({
        page: 2,
        limit: 50,
        role: ValidRoles.tecnico,
        isActive: false,
        search: 'Ana',
      });
    });

    it('un parametro que no existe o no vale es 400, no se ignora', async () => {
      for (const query of ['?sort=email', '?isActive=0', '?limit=1000'])
        await list('admin-token', query).expect(400);

      expect(findUsers).not.toHaveBeenCalled();
    });
  });

  it('sin token responde 401', async () => {
    await patch(technician.id, null, { isActive: false }).expect(401);

    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['tecnico', 'tecnico-token'],
    ['user', 'user-token'],
    ['sales', 'sales-token'],
  ])('un %s no puede desactivar a nadie: 403', async (_role, token) => {
    await patch(admin.id, token, { isActive: false }).expect(403);

    expect(update).not.toHaveBeenCalled();
  });

  it('un tecnico tampoco puede reactivarse ni tocarse a si mismo', async () => {
    await patch(technician.id, 'tecnico-token', { isActive: true }).expect(403);

    expect(update).not.toHaveBeenCalled();
  });

  it('el admin desactiva: 200 y el servicio recibe al admin del TOKEN', async () => {
    const response = await patch(technician.id, 'admin-token', {
      isActive: false,
    }).expect(200);

    expect(response.body).toEqual({ id: technician.id, isActive: false });
    expect(update).toHaveBeenCalledWith(
      technician.id,
      { isActive: false },
      admin,
    );
  });

  it('el admin reactiva: 200', async () => {
    await patch(technician.id, 'admin-token', { isActive: true }).expect(200);

    expect(update).toHaveBeenCalledWith(
      technician.id,
      { isActive: true },
      admin,
    );
  });

  it('un id que no es UUID responde 400', async () => {
    await patch('no-es-un-uuid', 'admin-token', { isActive: false }).expect(
      400,
    );

    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['sin isActive', {}],
    ['isActive no booleano', { isActive: 'false' }],
    ['isActive null', { isActive: null }],
  ])('%s responde 400', async (_label, body) => {
    await patch(technician.id, 'admin-token', body).expect(400);

    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['roles', { isActive: true, roles: [ValidRoles.admin] }],
    ['tokenVersion', { isActive: true, tokenVersion: 0 }],
    ['password', { isActive: true, password: 'Abc12345' }],
    ['email', { isActive: true, email: 'otro@acme.com' }],
  ])(
    'no acepta otros campos (%s): 400 y no se aplica nada',
    async (_field, body) => {
      await patch(technician.id, 'admin-token', body).expect(400);

      expect(update).not.toHaveBeenCalled();
    },
  );

  it('IDOR: un actor o un id enviados en el body no se aceptan; el actor sale del token', async () => {
    await patch(technician.id, 'admin-token', {
      isActive: false,
      adminId: technician.id,
      userId: admin.id,
    }).expect(400);

    await patch(technician.id, 'tecnico-token', {
      isActive: false,
      roles: [ValidRoles.admin],
    }).expect(403);

    expect(update).not.toHaveBeenCalled();
  });

  describe('PATCH /auth/users/:id/password', () => {
    const NEW_PASSWORD = 'NuevaClave2026';
    const valid = () => ({ newPassword: NEW_PASSWORD });

    /** Una direccion nueva en cada llamada: el limite se prueba aparte. */
    const anotherClient = () =>
      `198.18.${randomInt(0, 256)}.${randomInt(0, 256)}`;

    const patchPassword = (
      id: string,
      token: string | null,
      body: unknown,
      ip = anotherClient(),
    ) => {
      const call = request(server)
        .patch(`/auth/users/${id}/password`)
        .set('X-Forwarded-For', ip);

      if (token) call.set('Authorization', `Bearer ${token}`);

      return call.send(body as object);
    };

    it('el admin cambia la contrasena: 204 sin cuerpo y el servicio recibe al admin del TOKEN', async () => {
      const response = await patchPassword(
        technician.id,
        'admin-token',
        valid(),
      ).expect(204);

      expect(response.text).toBe('');
      expect(changePassword).toHaveBeenCalledWith(
        technician.id,
        valid(),
        admin,
      );
    });

    it('la de cualquier cuenta, la suya incluida: la decision es del servicio', async () => {
      await patchPassword(admin.id, 'admin-token', valid()).expect(204);

      expect(changePassword).toHaveBeenCalledWith(admin.id, valid(), admin);
    });

    it('sin token: 401', async () => {
      await patchPassword(technician.id, null, valid()).expect(401);

      expect(changePassword).not.toHaveBeenCalled();
    });

    it.each([
      ['tecnico', 'tecnico-token', admin.id],
      ['tecnico, sobre si mismo', 'tecnico-token', technician.id],
      ['user', 'user-token', technician.id],
      ['sales', 'sales-token', technician.id],
    ])('un %s no cambia contrasenas: 403', async (_role, token, id) => {
      await patchPassword(id, token, valid()).expect(403);

      expect(changePassword).not.toHaveBeenCalled();
    });

    it('un id que no es UUID responde 400', async () => {
      await patchPassword('no-es-un-uuid', 'admin-token', valid()).expect(400);

      expect(changePassword).not.toHaveBeenCalled();
    });

    it.each([
      ['sin newPassword', {}],
      ['newPassword null', { ...valid(), newPassword: null }],
      ['newPassword no es texto', { ...valid(), newPassword: 1234567890123 }],
      ['newPassword vacia', { ...valid(), newPassword: '' }],
      ['newPassword de 9 caracteres', { ...valid(), newPassword: 'Abcdefg12' }],
      [
        'newPassword de 51 caracteres',
        { ...valid(), newPassword: `Ab1${'x'.repeat(48)}` },
      ],
      [
        'newPassword sin mayuscula',
        { ...valid(), newPassword: 'nuevaclave2026' },
      ],
      [
        'newPassword sin minuscula',
        { ...valid(), newPassword: 'NUEVACLAVE2026' },
      ],
      [
        'newPassword sin numero ni simbolo',
        { ...valid(), newPassword: 'NuevaClaveSinNumero' },
      ],
    ])('%s responde 400', async (_label, body) => {
      const response = await patchPassword(
        technician.id,
        'admin-token',
        body,
      ).expect(400);

      // El error dice que regla fallo, nunca el valor recibido.
      expect(JSON.stringify(response.body)).not.toContain(NEW_PASSWORD);
      expect(changePassword).not.toHaveBeenCalled();
    });

    it('el patron largo no bloquea: 60 KB en newPassword responden 400 en el acto', async () => {
      const started = Date.now();

      await patchPassword(technician.id, 'admin-token', {
        ...valid(),
        newPassword: 'a'.repeat(60_000),
      }).expect(400);

      expect(Date.now() - started).toBeLessThan(1_000);
      expect(changePassword).not.toHaveBeenCalled();
    });

    it.each([
      [
        'newPassword de 10 caracteres',
        { ...valid(), newPassword: 'Abcdefgh12' },
      ],
      [
        'newPassword de 50 caracteres',
        { ...valid(), newPassword: `Ab1${'x'.repeat(47)}` },
      ],
      [
        'newPassword con simbolo y sin numero',
        { ...valid(), newPassword: 'Nueva-Clave' },
      ],
    ])('%s se acepta', async (_label, body) => {
      await patchPassword(technician.id, 'admin-token', body).expect(204);

      expect(changePassword).toHaveBeenCalledWith(technician.id, body, admin);
    });

    it.each([
      // Ya no se pide la contrasena del admin: enviarla es un campo mas.
      ['adminPassword', { adminPassword: 'Admin12345' }],
      ['email', { email: 'otro@acme.com' }],
      ['fullName', { fullName: 'Otro nombre' }],
      ['roles', { roles: [ValidRoles.admin] }],
      ['isActive', { isActive: true }],
      ['password', { password: NEW_PASSWORD }],
      ['currentPassword', { currentPassword: 'Vieja12345' }],
      ['tokenVersion', { tokenVersion: 0 }],
      ['userId', { userId: admin.id }],
      ['adminId', { adminId: technician.id }],
    ])(
      'no acepta otros campos (%s): 400 y no se cambia nada',
      async (_field, extra) => {
        await patchPassword(technician.id, 'admin-token', {
          ...valid(),
          ...extra,
        }).expect(400);

        expect(changePassword).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['un array', JSON.stringify([valid()])],
      ['un texto', JSON.stringify(NEW_PASSWORD)],
      ['null', 'null'],
      ['JSON roto', '{"newPassword": '],
    ])('un cuerpo que es %s responde 400', async (_label, raw) => {
      await request(server)
        .patch(`/auth/users/${technician.id}/password`)
        .set('X-Forwarded-For', anotherClient())
        .set('Authorization', 'Bearer admin-token')
        .set('Content-Type', 'application/json')
        .send(raw)
        .expect(400);

      expect(changePassword).not.toHaveBeenCalled();
    });

    describe('limite de intentos (por direccion de origen)', () => {
      const { capacity } = USER_PASSWORD_CHANGE_RATE_LIMIT;

      it('el mismo que el login: agotado, 429 AUTH_RATE_LIMITED sin llegar al servicio; otra direccion sigue', async () => {
        const ip = '203.0.113.71';

        for (let i = 0; i < capacity; i++)
          await patchPassword(technician.id, 'admin-token', valid(), ip).expect(
            204,
          );

        const { body } = (await patchPassword(
          technician.id,
          'admin-token',
          valid(),
          ip,
        ).expect(429)) as { body: Record<string, unknown> };

        expect(body).toMatchObject({
          statusCode: 429,
          code: AUTH_RATE_LIMITED,
        });
        expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(changePassword).toHaveBeenCalledTimes(capacity);

        await patchPassword(
          technician.id,
          'admin-token',
          valid(),
          '203.0.113.72',
        ).expect(204);
      });

      it('solo cuenta las peticiones de un admin autenticado: sin token o sin rol, siempre 401/403', async () => {
        const ip = '203.0.113.73';

        for (let i = 0; i < capacity * 3; i++) {
          await patchPassword(technician.id, null, valid(), ip).expect(401);
          await patchPassword(admin.id, 'tecnico-token', valid(), ip).expect(
            403,
          );
        }

        // El cupo del admin esta intacto.
        for (let i = 0; i < capacity; i++)
          await patchPassword(technician.id, 'admin-token', valid(), ip).expect(
            204,
          );

        await patchPassword(technician.id, 'admin-token', valid(), ip).expect(
          429,
        );
      });

      it('un 400 tambien cuenta, como en el login', async () => {
        const ip = '203.0.113.74';

        for (let i = 0; i < capacity; i++)
          await patchPassword(technician.id, 'admin-token', {}, ip).expect(400);

        await patchPassword(technician.id, 'admin-token', valid(), ip).expect(
          429,
        );
        expect(changePassword).not.toHaveBeenCalled();
      });
    });
  });

  describe('DELETE /auth/users/:id', () => {
    const del = (id: string, token: string | null, body?: object) => {
      const call = request(server).delete(`/auth/users/${id}`);

      if (token) call.set('Authorization', `Bearer ${token}`);

      return body ? call.send(body) : call;
    };

    it('sin token: 401; tecnico, user o sales: 403. El servicio ni se entera', async () => {
      await del(technician.id, null).expect(401);
      for (const token of ['tecnico-token', 'user-token', 'sales-token'])
        await del(admin.id, token).expect(403);

      expect(remove).not.toHaveBeenCalled();
    });

    it('un id que no es UUID responde 400', async () => {
      for (const id of ['abc', '123', 'not-a-uuid'])
        await del(id, 'admin-token').expect(400);

      expect(remove).not.toHaveBeenCalled();
    });

    it('el admin elimina: 204 sin cuerpo y el servicio recibe al admin del TOKEN', async () => {
      const response = await del(technician.id, 'admin-token').expect(204);

      expect(response.text).toBe('');
      expect(remove).toHaveBeenCalledWith(technician.id, admin);
    });

    it('un actor enviado en el body no cuenta: el que elimina es el del token', async () => {
      await del(technician.id, 'admin-token', {
        actorId: sales.id,
        adminId: sales.id,
      }).expect(204);

      expect(remove).toHaveBeenCalledWith(technician.id, admin);
    });

    it('los errores del servicio salen tal cual (codigo y cuerpo)', async () => {
      remove.mockRejectedValue(new UserNotFoundException());

      const response = await del(technician.id, 'admin-token').expect(404);

      expect(response.body).toEqual({
        statusCode: 404,
        code: USER_NOT_FOUND,
        message: 'User not found',
        error: 'Not Found',
      });
    });
  });
});
