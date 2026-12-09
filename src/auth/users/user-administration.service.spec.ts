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
import {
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

      // UPDATE users SET isActive, tokenVersion = tokenVersion + 1 ...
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
          row.isActive = changes.isActive as boolean;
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
});
