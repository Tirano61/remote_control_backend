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
import { SupportRequestsService } from '../../support-requests/support-requests.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { verifyPassword } from '../password';
import { ADMINISTRATOR_SET_LOCK, RemainingAccounts } from './administrator-set';
import {
  LAST_ACTIVE_ADMIN,
  LAST_USER,
  LastActiveAdminException,
  LastUserException,
  USER_NOT_FOUND,
  USER_REVOCATION_INCOMPLETE,
  USER_SELF_DEACTIVATION,
  USER_SELF_DELETION,
  UserNotFoundException,
  UserRevocationIncompleteException,
  UserSelfDeactivationException,
  UserSelfDeletionException,
} from './user-administration.errors';
import {
  DELETED_ACCOUNT_PASSWORD,
  UserAdministrationService,
} from './user-administration.service';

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
  let cancelOpenWithin: jest.Mock;
  /** Cuenta excluida en cada conteo de `countRemainingAccounts`. */
  let counts: string[];
  /** Lo que devuelve el conteo, si la prueba lo fija. */
  let remainingOverride: RemainingAccounts | undefined;
  /** Sentencias `manager.query` (el lock del conjunto de administradores). */
  let advisoryLocks: Array<{ sql: string; params: unknown[] }>;

  let admin: User;
  let technician: User;

  /** El admin tal como lo dejo la estrategia JWT en la request. */
  const actor = (): User => ({ ...admin }) as User;

  const manager = {
    // `pg_advisory_xact_lock` del conjunto de administradores.
    query: (sql: string, params: unknown[]) => {
      advisoryLocks.push({ sql, params });
      return Promise.resolve([]);
    },
    createQueryBuilder: (entity?: unknown) => {
      if (entity === User) {
        const query: LockQuery = {
          ids: [],
          orderBy: undefined,
          lock: undefined,
        };
        let excludedId: string | undefined;

        const builder = {
          // Conteo de `countRemainingAccounts`: cuentas no eliminadas sin la
          // excluida, y cuantas son administradores activos.
          select: () => builder,
          addSelect: () => builder,
          andWhere: (_sql: string, params: { excludedId: string }) => {
            excludedId = params.excludedId;
            return builder;
          },
          setParameter: () => builder,
          getRawOne: () => {
            counts.push(excludedId as string);

            // Estado que la API no puede producir (ver LAST_ACTIVE_ADMIN): lo
            // fija la prueba para ejercitar la comprobacion defensiva.
            if (remainingOverride) return Promise.resolve(remainingOverride);

            const rest = [...users.values()].filter(
              (user) => !user.deletedAt && user.id !== excludedId,
            );

            return Promise.resolve({
              accounts: rest.length,
              activeAdministrators: rest.filter(
                (user) =>
                  user.isActive && user.roles.includes(ValidRoles.admin),
              ).length,
            });
          },
          where: (_sql: string, params?: { ids: string[] }) => {
            if (params) {
              query.ids = params.ids;
              lockQueries.push(query);
            }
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
          if ('deletedAt' in changes) row.deletedAt = changes.deletedAt as Date;
          row.tokenVersion += 1;
          return builder;
        },
        execute: () => Promise.resolve({ affected: 1 }),
      };

      return builder;
    },
  };

  const dataSource = {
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

    closeLiveSessionsWithin = jest.fn(() => Promise.resolve([]));
    announceSystemClosures = jest.fn((sessions: RemoteSession[]) =>
      order.push(`announce:${sessions.length}`),
    );

    counts = [];
    advisoryLocks = [];
    remainingOverride = undefined;
    cancelOpenWithin = jest.fn(() => Promise.resolve([]));

    service = new UserAdministrationService(
      dataSource as unknown as DataSource,
      {
        closeLiveSessionsWithin,
        announceSystemClosures,
      } as unknown as RemoteSessionsService,
      revocation,
      { cancelOpenWithin } as unknown as SupportRequestsService,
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

    it('un usuario inexistente responde 404 USER_NOT_FOUND y no toca nada', async () => {
      const error = await service
        .update(randomUUID(), { isActive: false }, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual({
        statusCode: 404,
        code: USER_NOT_FOUND,
        message: 'User not found',
        error: 'Not Found',
      });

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
    const NEW_PASSWORD = 'NuevaClave2026';
    const dto = () => ({ newPassword: NEW_PASSWORD });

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
      expect(users.get(admin.id)).toEqual(admin);
      expect(revocation.isAdmissible(TECHNICIAN, admin.id, stampBefore)).toBe(
        true,
      );
    });

    it('bloquea en una sentencia las filas de la cuenta y del admin, en orden de id y FOR NO KEY UPDATE', async () => {
      await service.changePassword(technician.id, dto(), actor());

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
      expect(users.get(admin.id)).toEqual(admin);
      expect(order).toEqual(['announce:0', `revoke:${TECHNICIAN}:${other.id}`]);
    });

    it('la suya: su generacion avanza (tendra que entrar de nuevo), se revoca su identidad y se bloquea una sola fila', async () => {
      await service.changePassword(admin.id, dto(), actor());

      const stored = users.get(admin.id) as User;
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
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

      const stored = users.get(sales.id) as User;
      expect(await verifyPassword(NEW_PASSWORD, stored.password)).toBe(true);
      expect(stored.roles).toEqual([ValidRoles.sales, ValidRoles.user]);
    });

    it('cuenta inexistente: 404 y nada cambia', async () => {
      const before = new Map(
        [...users].map(([id, row]) => [id, { ...row } as User]),
      );

      await expect(
        service.changePassword(randomUUID(), dto(), actor()),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(users).toEqual(before);
      expect(updates).toEqual([]);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });

    describe('el admin que actua se relee con su fila bloqueada', () => {
      it.each([
        [
          'desactivado entre su autenticacion y el lock',
          (row: User) => (row.isActive = false),
          UnauthorizedException,
        ],
        [
          'con un token de una generacion anterior (su contrasena cambio, o se reactivo)',
          (row: User) => (row.tokenVersion += 1),
          UnauthorizedException,
        ],
        [
          'sin rol admin',
          (row: User) => (row.roles = [ValidRoles.tecnico]),
          ForbiddenException,
        ],
      ])('%s: rechazado y nada cambia', async (_label, change, expected) => {
        // `actor()` es lo que vio la estrategia JWT; la fila ya cambio.
        const seenByStrategy = actor();
        change(users.get(admin.id) as User);
        const before = { ...(users.get(technician.id) as User) };

        await expect(
          service.changePassword(technician.id, dto(), seenByStrategy),
        ).rejects.toBeInstanceOf(expected);

        expect(lockQueries).toHaveLength(1);
        expect(users.get(technician.id)).toEqual(before);
        expect(updates).toEqual([]);
        expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
        expect(order).toEqual([]);
      });

      it('cuenta del admin borrada: 401', async () => {
        const seenByStrategy = actor();
        users.delete(admin.id);

        await expect(
          service.changePassword(technician.id, dto(), seenByStrategy),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(updates).toEqual([]);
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

      const output = logged();
      expect(output).toContain(technician.id);
      expect(output).toContain(admin.id);
      for (const secret of [
        NEW_PASSWORD,
        (users.get(technician.id) as User).password,
        '$2b$',
        technician.email,
        admin.email,
      ])
        expect(output).not.toContain(secret);
    });
  });

  describe('conjunto de administradores en la desactivacion', () => {
    it('toma el lock del conjunto ANTES de bloquear ninguna fila', async () => {
      await service.update(technician.id, { isActive: false }, actor());

      expect(advisoryLocks).toEqual([
        {
          sql: 'SELECT pg_advisory_xact_lock($1, $2)',
          params: [...ADMINISTRATOR_SET_LOCK],
        },
      ]);
      expect(lockQueries).toHaveLength(1);
    });

    it('desactivar al ultimo administrador activo: 409 LAST_ACTIVE_ADMIN y nada cambia', async () => {
      const otherAdmin = buildUser({ roles: [ValidRoles.admin] });
      users.set(otherAdmin.id, { ...otherAdmin } as User);
      remainingOverride = { accounts: 2, activeAdministrators: 0 };

      const error = await service
        .update(otherAdmin.id, { isActive: false }, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(LastActiveAdminException);
      expect((error as LastActiveAdminException).getResponse()).toEqual({
        statusCode: 409,
        code: LAST_ACTIVE_ADMIN,
        message: 'The system must keep at least one active administrator',
        error: 'Conflict',
      });
      expect(counts).toEqual([otherAdmin.id]);
      expect((users.get(otherAdmin.id) as User).isActive).toBe(true);
      expect(updates).toEqual([]);
      expect(order).toEqual([]);
    });

    it('un tecnico no es administrador: se desactiva aunque no quede ningun admin activo', async () => {
      remainingOverride = { accounts: 1, activeAdministrators: 0 };

      await service.update(technician.id, { isActive: false }, actor());

      expect((users.get(technician.id) as User).isActive).toBe(false);
    });

    it('reactivar no cuenta nada', async () => {
      (users.get(technician.id) as User).isActive = false;

      await service.update(technician.id, { isActive: true }, actor());

      expect(counts).toEqual([]);
    });

    it('una cuenta eliminada no se reactiva ni recibe contrasena: 404 USER_NOT_FOUND', async () => {
      Object.assign(users.get(technician.id) as User, {
        isActive: false,
        deletedAt: new Date(),
      });

      await expect(
        service.update(technician.id, { isActive: true }, actor()),
      ).rejects.toBeInstanceOf(UserNotFoundException);
      await expect(
        service.changePassword(
          technician.id,
          { newPassword: 'NuevaClave2026' },
          actor(),
        ),
      ).rejects.toBeInstanceOf(UserNotFoundException);

      expect((users.get(technician.id) as User).isActive).toBe(false);
      expect(updates).toEqual([]);
    });
  });

  describe('eliminacion', () => {
    const deletion = () =>
      service.remove(technician.id, actor()).catch((caught: unknown) => caught);

    it('ADMIN elimina a un tecnico: marca, cierra, cancela, avisa y revoca, en ese orden', async () => {
      const session = liveSession(technician.id);
      closeLiveSessionsWithin.mockResolvedValue([session]);
      const stamp = revocation.stamp();

      await expect(
        service.remove(technician.id, actor()),
      ).resolves.toBeUndefined();

      const stored = users.get(technician.id) as User;
      expect(stored.deletedAt).toBeInstanceOf(Date);
      expect(stored.isActive).toBe(false);
      expect(stored.tokenVersion).toBe(1);
      expect(stored.password).toBe(DELETED_ACCOUNT_PASSWORD);
      // email, nombre y roles se conservan para el historial.
      expect(stored.email).toBe(technician.email);
      expect(stored.fullName).toBe(technician.fullName);
      expect(stored.roles).toEqual(technician.roles);

      expect(updates).toEqual([
        {
          deletedAt: expect.any(Date) as Date,
          isActive: false,
          password: DELETED_ACCOUNT_PASSWORD,
          tokenVersion: expect.any(Function) as () => string,
          updated_at: expect.any(Function) as () => string,
        },
      ]);

      expect(closeLiveSessionsWithin).toHaveBeenCalledWith(
        manager,
        { technicianId: technician.id },
        expect.any(Date),
      );
      expect(cancelOpenWithin).toHaveBeenCalledWith(
        manager,
        { technicianId: technician.id },
        expect.any(Date),
      );
      // La marca y el cierre usan la misma hora.
      const [, , closedAt] = closeLiveSessionsWithin.mock.calls[0] as [
        unknown,
        unknown,
        Date,
      ];
      const [, , cancelledAt] = cancelOpenWithin.mock.calls[0] as [
        unknown,
        unknown,
        Date,
      ];
      expect(cancelledAt).toBe(closedAt);
      expect(stored.deletedAt).toBe(closedAt);

      expect(order).toEqual([
        'announce:1',
        `revoke:${TECHNICIAN}:${technician.id}`,
      ]);
      expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
        false,
      );
    });

    it('lock del conjunto primero, despues las dos filas en orden de id y FOR NO KEY UPDATE', async () => {
      await service.remove(technician.id, actor());

      expect(advisoryLocks).toEqual([
        {
          sql: 'SELECT pg_advisory_xact_lock($1, $2)',
          params: [...ADMINISTRATOR_SET_LOCK],
        },
      ]);
      expect(lockQueries).toEqual([
        {
          ids: [technician.id, admin.id],
          orderBy: 'account.id',
          lock: 'for_no_key_update',
        },
      ]);
      expect(counts).toEqual([technician.id]);
    });

    it('a si mismo: 409 USER_SELF_DELETION y nada cambia', async () => {
      const error = await service
        .remove(admin.id, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UserSelfDeletionException);
      expect((error as UserSelfDeletionException).getResponse()).toEqual({
        statusCode: 409,
        code: USER_SELF_DELETION,
        message: 'An administrator cannot delete their own account',
        error: 'Conflict',
      });
      expect(users.get(admin.id)?.deletedAt).toBeUndefined();
      expect(updates).toEqual([]);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });

    it('inexistente: 404 USER_NOT_FOUND y nada cambia', async () => {
      const error = await service
        .remove(randomUUID(), actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(UserNotFoundException);
      expect((error as UserNotFoundException).getResponse()).toEqual({
        statusCode: 404,
        code: USER_NOT_FOUND,
        message: 'User not found',
        error: 'Not Found',
      });
      expect(updates).toEqual([]);
      expect(order).toEqual([]);
    });

    it('ya eliminada: no escribe nada, repite la barrera y responde 404', async () => {
      await service.remove(technician.id, actor());
      order.length = 0;
      updates.length = 0;
      closeLiveSessionsWithin.mockClear();

      await expect(deletion()).resolves.toBeInstanceOf(UserNotFoundException);

      expect(updates).toEqual([]);
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([`revoke:${TECHNICIAN}:${technician.id}`]);
    });

    it('el admin que actua se relee bloqueado: desactivado 401, otra generacion 401, sin rol 403', async () => {
      const cases: Array<[(row: User) => void, unknown]> = [
        [(row) => (row.isActive = false), UnauthorizedException],
        [(row) => (row.tokenVersion = 5), UnauthorizedException],
        [(row) => (row.roles = [ValidRoles.tecnico]), ForbiddenException],
      ];

      for (const [change, expected] of cases) {
        const original = { ...(users.get(admin.id) as User) } as User;
        change(users.get(admin.id) as User);

        await expect(deletion()).resolves.toBeInstanceOf(expected as never);

        users.set(admin.id, original);
      }

      expect(updates).toEqual([]);
      expect(order).toEqual([]);
    });

    it('LAST_ACTIVE_ADMIN: el ultimo administrador activo no se elimina', async () => {
      const otherAdmin = buildUser({ roles: [ValidRoles.admin] });
      users.set(otherAdmin.id, { ...otherAdmin } as User);
      remainingOverride = { accounts: 1, activeAdministrators: 0 };

      const error = await service
        .remove(otherAdmin.id, actor())
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(LastActiveAdminException);
      expect(users.get(otherAdmin.id)?.deletedAt).toBeUndefined();
      expect(closeLiveSessionsWithin).not.toHaveBeenCalled();
      expect(order).toEqual([]);
    });

    it('un administrador INACTIVO si se elimina aunque no quede otro activo', async () => {
      const inactiveAdmin = buildUser({
        roles: [ValidRoles.admin],
        isActive: false,
      });
      users.set(inactiveAdmin.id, { ...inactiveAdmin } as User);
      remainingOverride = { accounts: 1, activeAdministrators: 0 };

      await service.remove(inactiveAdmin.id, actor());

      expect(users.get(inactiveAdmin.id)?.deletedAt).toBeInstanceOf(Date);
    });

    it('LAST_USER: la ultima cuenta no se elimina', async () => {
      remainingOverride = { accounts: 0, activeAdministrators: 0 };

      const error = await deletion();

      expect(error).toBeInstanceOf(LastUserException);
      expect((error as LastUserException).getResponse()).toEqual({
        statusCode: 409,
        code: LAST_USER,
        message: 'The system must keep at least one account',
        error: 'Conflict',
      });
      expect(users.get(technician.id)?.deletedAt).toBeUndefined();
      expect(order).toEqual([]);
    });

    it('rollback: si algo falla dentro de la transaccion, la cuenta queda como estaba y nadie se desconecta', async () => {
      cancelOpenWithin.mockRejectedValue(new Error('la base fallo'));
      const stamp = revocation.stamp();

      await expect(deletion()).resolves.toEqual(new Error('la base fallo'));

      const stored = users.get(technician.id) as User;
      expect(stored.deletedAt).toBeUndefined();
      expect(stored.isActive).toBe(true);
      expect(stored.tokenVersion).toBe(0);
      expect(announceSystemClosures).not.toHaveBeenCalled();
      expect(revocation.isAdmissible(TECHNICIAN, technician.id, stamp)).toBe(
        true,
      );
    });

    it('error de la barrera tras el commit: 500 USER_REVOCATION_INCOMPLETE; repetir la reaplica y responde 404', async () => {
      let failing = true;
      revocation.subscribe(() => {
        if (failing) throw new Error('no se pudo barrer los sockets');
      });

      const error = await deletion();

      expect(error).toBeInstanceOf(UserRevocationIncompleteException);
      expect(users.get(technician.id)?.deletedAt).toBeInstanceOf(Date);

      // Sigue fallando: otra vez 500, la eliminacion no se repite.
      await expect(deletion()).resolves.toBeInstanceOf(
        UserRevocationIncompleteException,
      );
      expect(updates).toHaveLength(1);

      failing = false;
      await expect(deletion()).resolves.toBeInstanceOf(UserNotFoundException);
    });

    it('al logger solo llegan ids', async () => {
      closeLiveSessionsWithin.mockResolvedValue([liveSession(technician.id)]);
      cancelOpenWithin.mockResolvedValue([
        {
          id: randomUUID(),
          deviceId: randomUUID(),
          technicianId: technician.id,
          previousStatus: 'ASSIGNED',
        },
      ]);

      await service.remove(technician.id, actor());

      const output = (['log', 'warn', 'error'] as const)
        .flatMap((level) =>
          (
            Logger.prototype[level] as unknown as jest.Mock<unknown, unknown[]>
          ).mock.calls.flat(),
        )
        .map((value) => String(value))
        .join('\n');

      expect(output).toContain(
        `User ${technician.id} deleted by admin ${admin.id}`,
      );
      expect(output).toContain('1 assigned support request(s) cancelled');
      for (const secret of [
        technician.email,
        technician.fullName,
        admin.email,
        'hash-que-nunca-debe-salir',
      ])
        expect(output).not.toContain(secret);
    });
  });
});
