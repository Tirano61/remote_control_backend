import {
  ForbiddenException,
  HttpStatus,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { RemoteSession } from '../../remote-sessions/entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../../remote-sessions/enums/remote-session-ended-by.enum';
import { RemoteSessionStatus } from '../../remote-sessions/enums/remote-session-status.enum';
import { RemoteSessionsService } from '../../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { hashPassword, verifyPassword } from '../password';
import {
  ADMIN_PASSWORD_INVALID,
  AdminPasswordInvalidException,
  USER_REVOCATION_INCOMPLETE,
  USER_SELF_DEACTIVATION,
  UserRevocationIncompleteException,
  UserSelfDeactivationException,
} from './user-administration.errors';
import { UserAdministrationService } from './user-administration.service';

/**
 * Desactivacion/reactivacion administrativa, con PostgreSQL sustituido por un
 * doble en memoria que reproduce lo que importa aqui:
 *
 * - el SELECT ... FOR NO KEY UPDATE de las cuentas (que se anota para
 *   comprobar que se piden las dos filas, en orden y con ese lock);
 * - el UPDATE de `isActive` + `tokenVersion`;
 * - el rollback: si la transaccion falla, las cuentas vuelven a como estaban.
 *
 * La barrera de revocacion es la real. El cierre de sesiones es un doble: su
 * transicion y su lock estan cubiertos en `remote-sessions.service.spec.ts`, y
 * todo junto contra PostgreSQL y Socket.IO reales en
 * `test/technician-revocation.db-spec.ts`.
 */

const { TECHNICIAN } = RevocableIdentityKind;

const buildUser = (overrides: Partial<User> = {}): User =>
  ({
    id: randomUUID(),
    email: `${randomUUID()}@acme.com`,
    password: 'hash-que-nunca-debe-salir',
    fullName: 'Cuenta de prueba',
    isActive: true,
    roles: [ValidRoles.tecnico],
    tokenVersion: 0,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  }) as User;

const liveSession = (technicianId: string): RemoteSession =>
  ({
    id: randomUUID(),
    supportRequestId: randomUUID(),
    deviceId: randomUUID(),
    technicianId,
    status: RemoteSessionStatus.CLOSED,
    endedBy: RemoteSessionEndedBy.SYSTEM,
    endedAt: new Date(),
  }) as RemoteSession;

interface LockQuery {
  ids: string[];
  orderBy: string | undefined;
  lock: string | undefined;
}

describe('UserAdministrationService', () => {
  let service: UserAdministrationService;
  let users: Map<string, User>;
  let lockQueries: LockQuery[];
  let updates: Array<Record<string, unknown>>;
  let revocation: IdentityRevocationService;
  let order: string[];
  let closeLiveSessionsWithin: jest.Mock;
  let announceSystemClosures: jest.Mock;

  let admin: User;
  let technician: User;

  /** El admin tal como lo dejo la estrategia JWT en la request. */
  const actor = (): User => ({ ...admin }) as User;

  const manager = {
    createQueryBuilder: (entity?: unknown) => {
      if (entity === User) {
        const query: LockQuery = {
          ids: [],
          orderBy: undefined,
          lock: undefined,
        };
        lockQueries.push(query);

        const builder = {
          where: (_sql: string, params: { ids: string[] }) => {
            query.ids = params.ids;
            return builder;
          },
          orderBy: (column: string) => {
            query.orderBy = column;
            return builder;
          },
          setLock: (mode: string) => {
            query.lock = mode;
            return builder;
          },
          getMany: () =>
            Promise.resolve(
              [...query.ids]
                .sort()
                .map((id) => users.get(id))
                .filter((user): user is User => user !== undefined)
                .map((user) => ({ ...user }) as User),
            ),
        };

        return builder;
      }

      // UPDATE users SET isActive | password, tokenVersion = tokenVersion + 1
      let changes: Record<string, unknown> = {};
      const builder = {
        update: () => builder,
        set: (values: Record<string, unknown>) => {
          changes = values;
          return builder;
        },
        where: (_sql: string, { id }: { id: string }) => {
          const row = users.get(id) as User;
          updates.push(changes);
          if ('isActive' in changes) row.isActive = changes.isActive as boolean;
          if ('password' in changes) row.password = changes.password as string;
          row.tokenVersion += 1;
          return builder;
        },
        execute: () => Promise.resolve({ affected: 1 }),
      };

      return builder;
    },
  };

  /**
   * Lectura del administrador fuera de la transaccion (`changePassword`, paso
   * 1): una copia de la fila, con las columnas pedidas.
   */
  const findOne = jest.fn();
  const readAccount = ({
    where: { id },
  }: {
    where: { id: string };
  }): Promise<User | null> => {
    const row = users.get(id);

    return Promise.resolve(row ? ({ ...row } as User) : null);
  };

  const dataSource = {
    getRepository: (entity: unknown) => {
      if (entity !== User) throw new Error('repositorio inesperado');

      return { findOne };
    },
    transaction: async (run: (m: unknown) => Promise<unknown>) => {
      const snapshot = new Map(
        [...users].map(([id, user]) => [id, { ...user } as User]),
      );

      try {
        return await run(manager);
      } catch (error) {
        users = snapshot;
        throw error;
      }
    },
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    admin = buildUser({ fullName: 'Admin', roles: [ValidRoles.admin] });
    technician = buildUser({ fullName: 'Ana Tecnica' });
    users = new Map([
      [admin.id, { ...admin } as User],
      [technician.id, { ...technician } as User],
    ]);
    lockQueries = [];
    updates = [];
    order = [];

    revocation = new IdentityRevocationService();
    revocation.subscribe((kind, id) => order.push(`revoke:${kind}:${id}`));

    findOne.mockReset();
    findOne.mockImplementation(readAccount);

    closeLiveSessionsWithin = jest.fn(() => Promise.resolve([]));
    announceSystemClosures = jest.fn((sessions: RemoteSession[]) =>
      order.push(`announce:${sessions.length}`),
    );

    service = new UserAdministrationService(
      dataSource as unknown as DataSource,
      {
        closeLiveSessionsWithin,
        announceSystemClosures,
      } as unknown as RemoteSessionsService,
      revocation,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('desactivacion', () => {
    it('ADMIN desactiva a un tecnico: escribe, cierra sus sesiones, avisa y revoca, en ese orden', async () => {
      const session = liveSession(technician.id);
      closeLiveSessionsWithin.mockResolvedValue([session]);
      const stampBefore = revocation.stamp();

      const response = await service.update(
        technician.id,
        { isActive: false },
        actor(),
      );

      expect(response).toEqual({
        id: technician.id,
        email: technician.email,
        fullName: technician.fullName,
        roles: [ValidRoles.tecnico],
        isActive: false,
      });

      const stored = users.get(technician.id) as User;
      expect(stored.isActive).toBe(false);
      expect(stored.tokenVersion).toBe(1);

      expect(closeLiveSessionsWithin).toHaveBeenCalledWith(
        manager,
        { technicianId: technician.id },
        expect.any(Date),
      );
      expect(announceSystemClosures).toHaveBeenCalledWith([session]);

      // Primero el aviso (aun llega al tecnico), despues la barrera.
      expect(order).toEqual([
        'announce:1',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
      expect(
        revocation.isAdmissible(TECHNICIAN, technician.id, stampBefore),
      ).toBe(false);
    });

    it('bloquea en una sentencia las filas de la cuenta y del admin, en orden de id y FOR NO KEY UPDATE', async () => {
      await service.update(technician.id, { isActive: false }, actor());

      expect(lockQueries).toEqual([
        {
          ids: [technician.id, admin.id],
          orderBy: 'account.id',
          lock: 'for_no_key_update',
        },
      ]);
    });

    it('varias sesiones vivas: se avisan todas antes de revocar', async () => {
      const sessions = [liveSession(technician.id), liveSession(technician.id)];
      closeLiveSessionsWithin.mockResolvedValue(sessions);

      await service.update(technician.id, { isActive: false }, actor());

      expect(announceSystemClosures).toHaveBeenCalledWith(sessions);
      expect(order).toEqual([
        'announce:2',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
    });

    it('nunca devuelve el hash ni la generacion de tokens', async () => {
      const response = await service.update(
        technician.id,
        { isActive: false },
        actor(),
      );

      expect(response).not.toHaveProperty('password');
      expect(response).not.toHaveProperty('tokenVersion');
      expect(response).not.toHaveProperty('token');
    });

    it('doble desactivacion: no reescribe ni cambia la generacion, pero repite cierre y barrera (idempotente)', async () => {
      await service.update(technician.id, { isActive: false }, actor());
      const second = await service.update(
        technician.id,
        { isActive: false },
        actor(),
      );

      expect(second.isActive).toBe(false);
      expect(updates).toHaveLength(1);
      expect((users.get(technician.id) as User).tokenVersion).toBe(1);
      // Sin sesiones que cerrar no se avisa nada; la barrera se repite.
      expect(closeLiveSessionsWithin).toHaveBeenCalledTimes(2);
      expect(order).toEqual([
        'announce:0',
        `revoke:${TECHNICIAN}:${technician.id}`,
        'announce:0',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
    });

    it('un usuario inexistente responde 404 y no toca nada', async () => {
      await expect(
        service.update(randomUUID(), { isActive: false }, actor()),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(updates).toEqual([]);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });

    it('un admin no se desactiva a si mismo: 409 USER_SELF_DEACTIVATION y nada cambia', async () => {
      const error = await service
        .update(admin.id, { isActive: false }, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UserSelfDeactivationException);
      expect((error as UserSelfDeactivationException).getStatus()).toBe(
        HttpStatus.CONFLICT,
      );
      expect((error as UserSelfDeactivationException).getResponse()).toEqual(
        expect.objectContaining({ code: USER_SELF_DEACTIVATION }),
      );
      expect((users.get(admin.id) as User).isActive).toBe(true);
      expect(order).toEqual([]);
    });

    it('otro admin puede ser desactivado; el que actua sigue activo, asi que nunca quedan cero', async () => {
      const otherAdmin = buildUser({ roles: [ValidRoles.admin] });
      users.set(otherAdmin.id, { ...otherAdmin } as User);

      await service.update(otherAdmin.id, { isActive: false }, actor());

      expect((users.get(otherAdmin.id) as User).isActive).toBe(false);
      expect((users.get(admin.id) as User).isActive).toBe(true);
    });

    it('un usuario sin rol de tecnico tambien se desactiva por la misma via', async () => {
      const plain = buildUser({ roles: [ValidRoles.user] });
      users.set(plain.id, { ...plain } as User);

      await service.update(plain.id, { isActive: false }, actor());

      expect((users.get(plain.id) as User).isActive).toBe(false);
      expect(order).toEqual(['announce:0', `revoke:${TECHNICIAN}:${plain.id}`]);
    });
  });

  describe('el admin que actua se relee con su fila bloqueada', () => {
    it('desactivado entre su autenticacion y el lock: 401 y nada cambia', async () => {
      (users.get(admin.id) as User).isActive = false;

      await expect(
        service.update(technician.id, { isActive: false }, actor()),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect((users.get(technician.id) as User).isActive).toBe(true);
      expect(order).toEqual([]);
    });

    it('con un token de una generacion anterior: 401', async () => {
      (users.get(admin.id) as User).tokenVersion = 2;

      await expect(
        service.update(technician.id, { isActive: false }, actor()),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect(updates).toEqual([]);
    });

    it('sin rol admin: 403', async () => {
      (users.get(admin.id) as User).roles = [ValidRoles.tecnico];

      await expect(
        service.update(technician.id, { isActive: false }, actor()),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(updates).toEqual([]);
    });

    it('dos admins que se desactivan a la vez: el segundo ya se lee inactivo y responde 401', async () => {
      const otherAdmin = buildUser({ roles: [ValidRoles.admin] });
      users.set(otherAdmin.id, { ...otherAdmin } as User);

      // El primero gano el lock y confirmo.
      await service.update(otherAdmin.id, { isActive: false }, actor());

      // El segundo autentico antes (su User del request dice activo).
      await expect(
        service.update(admin.id, { isActive: false }, {
          ...otherAdmin,
        } as User),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      expect((users.get(admin.id) as User).isActive).toBe(true);
    });
  });

  describe('reactivacion', () => {
    it('reactiva con una generacion nueva y revoca los restos de antes', async () => {
      await service.update(technician.id, { isActive: false }, actor());
      order.length = 0;

      const response = await service.update(
        technician.id,
        { isActive: true },
        actor(),
      );

      expect(response.isActive).toBe(true);
      const stored = users.get(technician.id) as User;
      expect(stored.isActive).toBe(true);
      // Una por la desactivacion, otra por la reactivacion: ni el token de
      // antes de desactivar ni ninguno intermedio vuelve a valer.
      expect(stored.tokenVersion).toBe(2);
      expect(order).toEqual([
        'announce:0',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
    });

    it('reactivar una cuenta ya activa no escribe, no cierra y no revoca', async () => {
      const response = await service.update(
        technician.id,
        { isActive: true },
        actor(),
      );

      expect(response.isActive).toBe(true);
      expect(updates).toEqual([]);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });
  });

  describe('fallos', () => {
    it('rollback de PostgreSQL: la cuenta queda como estaba y no se avisa ni se revoca', async () => {
      closeLiveSessionsWithin.mockRejectedValue(new Error('PostgreSQL cayo'));
      const stamp = revocation.stamp();

      await expect(
        service.update(technician.id, { isActive: false }, actor()),
      ).rejects.toThrow('PostgreSQL cayo');

      const stored = users.get(technician.id) as User;
      expect(stored.isActive).toBe(true);
      expect(stored.tokenVersion).toBe(0);
      expect(announceSystemClosures).not.toHaveBeenCalled();
      expect(order).toEqual([]);
      expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
        true,
      );
    });

    it('error despues del commit (un efecto de la barrera falla): 500 USER_REVOCATION_INCOMPLETE; repetir lo completa', async () => {
      let failing = true;
      revocation.subscribe(() => {
        if (failing) throw new Error('no se pudo barrer los sockets');
      });
      const stamp = revocation.stamp();

      const error = await service
        .update(technician.id, { isActive: false }, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UserRevocationIncompleteException);
      expect((error as UserRevocationIncompleteException).getStatus()).toBe(
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
      expect(
        (error as UserRevocationIncompleteException).getResponse(),
      ).toEqual(expect.objectContaining({ code: USER_REVOCATION_INCOMPLETE }));

      // El cambio esta confirmado y la barrera levantada igualmente.
      expect((users.get(technician.id) as User).isActive).toBe(false);
      expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
        false,
      );
      // Los demas efectos se ejecutaron.
      expect(order).toContain(`revoke:${TECHNICIAN}:${technician.id}`);

      failing = false;

      await expect(
        service.update(technician.id, { isActive: false }, actor()),
      ).resolves.toMatchObject({ isActive: false });
      expect((users.get(technician.id) as User).tokenVersion).toBe(1);
    });
  });

  describe('cambio de contrasena', () => {
    const ADMIN_PASSWORD = 'Admin12345';
    const NEW_PASSWORD = 'NuevaClave2026';
    const dto = (adminPassword = ADMIN_PASSWORD) => ({
      newPassword: NEW_PASSWORD,
      adminPassword,
    });

    /** Un hash bcrypt de verdad, una vez: cuesta lo mismo que en produccion. */
    let adminHash: string;

    beforeAll(() => {
      adminHash = hashPassword(ADMIN_PASSWORD);
    });

    beforeEach(() => {
      (users.get(admin.id) as User).password = adminHash;
    });

    /** Lo que se escribio en el logger, en todos los niveles. */
    const logged = (): string =>
      (['log', 'warn', 'error'] as const)
        .flatMap((level) =>
          (
            Logger.prototype[level] as unknown as jest.Mock<unknown, unknown[]>
          ).mock.calls.flat(),
        )
        .map((value) => String(value))
        .join('\n');

    const expectNothingChanged = (before: Map<string, User>) => {
      expect(updates).toEqual([]);
      for (const [id, row] of before) expect(users.get(id)).toEqual(row);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(announceSystemClosures).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    };

    const snapshot = () =>
      new Map([...users].map(([id, row]) => [id, { ...row } as User]));

    it('ADMIN cambia la de un tecnico: hash nuevo, generacion nueva, sesiones cerradas, aviso y barrera, en ese orden', async () => {
      const session = liveSession(technician.id);
      closeLiveSessionsWithin.mockResolvedValue([session]);
      const stampBefore = revocation.stamp();
      const before = { ...(users.get(technician.id) as User) };

      await expect(
        service.changePassword(technician.id, dto(), actor()),
      ).resolves.toBeUndefined();

      const stored = users.get(technician.id) as User;

      // El formato del alta y del login: bcrypt con el coste de la aplicacion.
      expect(stored.password).toMatch(/^\$2b\$10\$/);
      expect(stored.password).not.toBe(before.password);
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
      expect(stored.tokenVersion).toBe(before.tokenVersion + 1);

      // Nada mas de la cuenta cambia.
      expect(stored).toEqual({
        ...before,
        password: stored.password,
        tokenVersion: before.tokenVersion + 1,
      });
      expect(updates).toHaveLength(1);
      expect(Object.keys(updates[0]).sort()).toEqual([
        'password',
        'tokenVersion',
        'updated_at',
      ]);

      expect(closeLiveSessionsWithin).toHaveBeenCalledWith(
        manager,
        { technicianId: technician.id },
        expect.any(Date),
      );
      expect(announceSystemClosures).toHaveBeenCalledWith([session]);
      expect(order).toEqual([
        'announce:1',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
      expect(
        revocation.isAdmissible(TECHNICIAN, technician.id, stampBefore),
      ).toBe(false);

      // El admin que actua no cambia: su sesion sigue.
      expect((users.get(admin.id) as User).tokenVersion).toBe(0);
      expect(revocation.isAdmissible(TECHNICIAN, admin.id, stampBefore)).toBe(
        true,
      );
    });

    it('lee al admin con su hash y lo bloquea despues, junto a la cuenta, en una sentencia, en orden de id y FOR NO KEY UPDATE', async () => {
      await service.changePassword(technician.id, dto(), actor());

      expect(findOne).toHaveBeenCalledTimes(1);
      expect(findOne).toHaveBeenCalledWith({
        where: { id: admin.id },
        select: {
          id: true,
          fullName: true,
          isActive: true,
          roles: true,
          tokenVersion: true,
          password: true,
        },
      });
      expect(lockQueries).toEqual([
        {
          ids: [technician.id, admin.id],
          orderBy: 'account.id',
          lock: 'for_no_key_update',
        },
      ]);
    });

    it('la de otro administrador: cambia la suya, no la del que actua', async () => {
      const other = buildUser({ roles: [ValidRoles.admin] });
      users.set(other.id, { ...other } as User);

      await service.changePassword(other.id, dto(), actor());

      const stored = users.get(other.id) as User;
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
      expect(stored.tokenVersion).toBe(1);
      expect(stored.roles).toEqual([ValidRoles.admin]);
      expect((users.get(admin.id) as User).password).toBe(adminHash);
      expect((users.get(admin.id) as User).tokenVersion).toBe(0);
      expect(order).toEqual(['announce:0', `revoke:${TECHNICIAN}:${other.id}`]);
    });

    it('la suya: su generacion avanza (tendra que entrar de nuevo), se revoca su identidad y se bloquea una sola fila', async () => {
      await service.changePassword(admin.id, dto(), actor());

      const stored = users.get(admin.id) as User;
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
      expect(await verifyPassword(ADMIN_PASSWORD, stored.password)).toBe(false);
      expect(stored.tokenVersion).toBe(1);
      expect(stored.isActive).toBe(true);
      expect(stored.roles).toEqual([ValidRoles.admin]);
      expect(lockQueries[0].ids).toEqual([admin.id]);
      expect(order).toEqual(['announce:0', `revoke:${TECHNICIAN}:${admin.id}`]);
      expect(logged()).toContain('(own account)');
    });

    it('una cuenta inactiva: la contrasena cambia y la cuenta sigue inactiva', async () => {
      (users.get(technician.id) as User).isActive = false;

      await service.changePassword(technician.id, dto(), actor());

      const stored = users.get(technician.id) as User;
      expect(stored.isActive).toBe(false);
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
      expect(stored.tokenVersion).toBe(1);
    });

    it('una cuenta sin rol de tecnico tambien', async () => {
      const sales = buildUser({ roles: [ValidRoles.sales, ValidRoles.user] });
      users.set(sales.id, { ...sales } as User);

      await service.changePassword(sales.id, dto(), actor());

      expect(
        await verifyPassword(
          NEW_PASSWORD,
          (users.get(sales.id) as User).password,
        ),
      ).toBe(true);
      expect((users.get(sales.id) as User).roles).toEqual([
        ValidRoles.sales,
        ValidRoles.user,
      ]);
    });

    describe('la contrasena del administrador', () => {
      it.each([
        ['equivocada', 'Otra12345'],
        ['sin formato de contrasena', 'zzzz'],
        ['la nueva, no la actual', NEW_PASSWORD],
      ])(
        '%s: 403 ADMIN_PASSWORD_INVALID sin bloquear, escribir ni revocar nada',
        async (_label, wrong) => {
          const before = snapshot();
          const stamp = revocation.stamp();

          const error = await service
            .changePassword(technician.id, dto(wrong), actor())
            .catch((caught: unknown) => caught);

          expect(error).toBeInstanceOf(AdminPasswordInvalidException);
          expect((error as AdminPasswordInvalidException).getStatus()).toBe(
            HttpStatus.FORBIDDEN,
          );
          expect(
            (error as AdminPasswordInvalidException).getResponse(),
          ).toEqual({
            statusCode: HttpStatus.FORBIDDEN,
            code: ADMIN_PASSWORD_INVALID,
            message: 'The administrator password is not valid',
            error: 'Forbidden',
          });

          expect(lockQueries).toEqual([]);
          expectNothingChanged(before);
          expect(
            revocation.isAdmissible(TECHNICIAN, technician.id, stamp),
          ).toBe(true);

          // Queda constancia de quien y sobre quien; nada de la contrasena.
          expect(logged()).toContain(admin.id);
          expect(logged()).toContain(technician.id);
          expect(logged()).not.toContain(wrong);
        },
      );

      it('se comprueba antes que la existencia de la cuenta: con una equivocada, un id inexistente tambien es 403', async () => {
        await expect(
          service.changePassword(randomUUID(), dto('Otra12345'), actor()),
        ).rejects.toBeInstanceOf(AdminPasswordInvalidException);
        expect(lockQueries).toEqual([]);
      });
    });

    it('cuenta inexistente: 404, con la contrasena del admin correcta, y nada cambia', async () => {
      const before = snapshot();

      await expect(
        service.changePassword(randomUUID(), dto(), actor()),
      ).rejects.toBeInstanceOf(NotFoundException);

      expectNothingChanged(before);
    });

    describe('el admin que actua sigue autorizado', () => {
      it.each([
        [
          'desactivado',
          (row: User) => (row.isActive = false),
          UnauthorizedException,
        ],
        [
          'con otra generacion de token (su contrasena cambio, o se reactivo)',
          (row: User) => (row.tokenVersion += 1),
          UnauthorizedException,
        ],
        [
          'sin rol admin',
          (row: User) => (row.roles = [ValidRoles.tecnico]),
          ForbiddenException,
        ],
      ])(
        '%s antes de la comprobacion: rechazado sin mirar la contrasena',
        async (_label, change, expected) => {
          change(users.get(admin.id) as User);
          const before = snapshot();

          await expect(
            service.changePassword(technician.id, dto(), actor()),
          ).rejects.toBeInstanceOf(expected);

          expect(lockQueries).toEqual([]);
          expectNothingChanged(before);
        },
      );

      it.each([
        [
          'desactivado',
          (row: User) => (row.isActive = false),
          UnauthorizedException,
        ],
        [
          'con otra generacion de token (otro admin le cambio la contrasena)',
          (row: User) => {
            row.password = hashPassword('OtraDistinta1');
            row.tokenVersion += 1;
          },
          UnauthorizedException,
        ],
        [
          'sin rol admin',
          (row: User) => (row.roles = [ValidRoles.tecnico]),
          ForbiddenException,
        ],
      ])(
        '%s entre la comprobacion y el lock: lo ve la transaccion y nada cambia',
        async (_label, change, expected) => {
          // La comprobacion lee la fila buena; justo despues se confirma el
          // cambio, antes de que la transaccion la bloquee.
          findOne.mockImplementationOnce(async (options: never) => {
            const row = await readAccount(options);
            change(users.get(admin.id) as User);
            return row;
          });
          const before = { ...(users.get(technician.id) as User) };

          await expect(
            service.changePassword(technician.id, dto(), actor()),
          ).rejects.toBeInstanceOf(expected);

          expect(lockQueries).toHaveLength(1);
          expect(users.get(technician.id)).toEqual(before);
          expect(updates).toEqual([]);
          expect(order).toEqual([]);
        },
      );

      it('cuenta del admin borrada: 401', async () => {
        users.delete(admin.id);

        await expect(
          service.changePassword(technician.id, dto(), actor()),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(lockQueries).toEqual([]);
      });
    });

    describe('fallos', () => {
      it('rollback de PostgreSQL: contrasena y generacion como estaban; ni aviso ni barrera', async () => {
        closeLiveSessionsWithin.mockRejectedValue(new Error('PostgreSQL cayo'));
        const before = { ...(users.get(technician.id) as User) };
        const stamp = revocation.stamp();

        await expect(
          service.changePassword(technician.id, dto(), actor()),
        ).rejects.toThrow('PostgreSQL cayo');

        expect(users.get(technician.id)).toEqual(before);
        expect(announceSystemClosures).not.toHaveBeenCalled();
        expect(order).toEqual([]);
        expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
          true,
        );
      });

      it('error despues del commit: 500 USER_REVOCATION_INCOMPLETE con la contrasena ya cambiada; repetir lo completa', async () => {
        let failing = true;
        revocation.subscribe(() => {
          if (failing) throw new Error('no se pudo barrer los sockets');
        });
        const stamp = revocation.stamp();

        const error = await service
          .changePassword(technician.id, dto(), actor())
          .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(UserRevocationIncompleteException);
        expect(
          (error as UserRevocationIncompleteException).getResponse(),
        ).toEqual(
          expect.objectContaining({ code: USER_REVOCATION_INCOMPLETE }),
        );

        const stored = users.get(technician.id) as User;
        expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
        expect(stored.tokenVersion).toBe(1);
        expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
          false,
        );

        failing = false;

        await expect(
          service.changePassword(technician.id, dto(), actor()),
        ).resolves.toBeUndefined();
        expect((users.get(technician.id) as User).tokenVersion).toBe(2);
      });
    });

    it('al logger solo llegan ids: ni contrasenas ni hashes', async () => {
      closeLiveSessionsWithin.mockResolvedValue([liveSession(technician.id)]);

      await service.changePassword(technician.id, dto(), actor());
      await service
        .changePassword(technician.id, dto('Otra12345'), actor())
        .catch(() => undefined);

      const output = logged();
      expect(output).toContain(technician.id);
      expect(output).toContain(admin.id);
      for (const secret of [
        NEW_PASSWORD,
        ADMIN_PASSWORD,
        'Otra12345',
        adminHash,
        (users.get(technician.id) as User).password,
        '$2b$',
        technician.email,
        admin.email,
      ])
        expect(output).not.toContain(secret);
    });
  });
});
