import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { Server } from 'http';
import * as request from 'supertest';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { UserAdministrationController } from './user-administration.controller';
import { UserAdministrationService } from './user-administration.service';

/**
 * Contrato HTTP de `PATCH /auth/users/:id`: quien puede llamarlo y que body
 * acepta. Mismo enfoque que `auth.controller.spec.ts`: el JWT se sustituye por
 * un guard que traduce un bearer conocido a un usuario y el guard de roles es
 * el real.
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
  let app: INestApplication;
  let server: Server;
  const update = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [UserAdministrationController],
      providers: [{ provide: UserAdministrationService, useValue: { update } }],
    })
      .overrideGuard(AuthGuard())
      .useClass(FakeUserAuthGuard)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    update.mockReset();
    update.mockImplementation((id: string, dto: { isActive: boolean }) =>
      Promise.resolve({ id, isActive: dto.isActive }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const patch = (id: string, token: string | null, body: unknown) => {
    const call = request(server).patch(`/auth/users/${id}`);

    if (token) call.set('Authorization', `Bearer ${token}`);

    return call.send(body as object);
  };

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
});
