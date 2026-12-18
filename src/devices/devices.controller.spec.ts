import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { META_ROLES } from '../auth/decorators/role-protected.decorator';
import { ValidRoles } from '../auth/interfaces/valid-roles';
import { DevicesController } from './devices.controller';

/**
 * Roles EFECTIVOS de cada ruta, resueltos como lo hace `UserRoleGuard`.
 *
 * Los del controlador incluyen a `tecnico`: una ruta nueva que escriba y olvide
 * su `@Auth(ValidRoles.admin)` quedaria abierta para todos los tecnicos. Esta
 * prueba la encuentra. Por HTTP y con PostgreSQL:
 * `test/device-administration.db-spec.ts`.
 */
describe('DevicesController (roles)', () => {
  const prototype = DevicesController.prototype as unknown as Record<
    string,
    () => unknown
  >;
  const handlers = Object.getOwnPropertyNames(prototype)
    .map((name) => ({
      name,
      method: Reflect.getMetadata(METHOD_METADATA, prototype[name]) as
        | RequestMethod
        | undefined,
      roles: new Reflector().getAllAndOverride<ValidRoles[]>(META_ROLES, [
        prototype[name],
        DevicesController,
      ]),
    }))
    .filter(({ method }) => method !== undefined);

  it('(control) ve las rutas', () => {
    expect(handlers.map(({ name }) => name).sort()).toEqual([
      'create',
      'createEnrollment',
      'findAll',
      'findOne',
      'update',
    ]);
  });

  it('leer es de admin y tecnico; todo lo demas, solo de admin', () => {
    for (const { name, method, roles } of handlers)
      expect([name, roles]).toEqual([
        name,
        method === RequestMethod.GET
          ? [ValidRoles.admin, ValidRoles.tecnico]
          : [ValidRoles.admin],
      ]);
  });
});
