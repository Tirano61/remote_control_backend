import { JwtService } from '@nestjs/jwt';
import type { LogLevel } from '@nestjs/common';
import { randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { inspect } from 'util';
import { In, IsNull, Not, QueryRunner } from 'typeorm';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { hashPassword } from '../src/auth/password';
import {
  AccountRemoval,
  assertAccountsRemain,
  countRemainingAccounts,
} from '../src/auth/users/administrator-set';
import {
  LastActiveAdminException,
  LastUserException,
} from '../src/auth/users/user-administration.errors';
import { DELETED_ACCOUNT_PASSWORD } from '../src/auth/users/user-administration.service';
import { SafeConsoleLogger } from '../src/common/safe-console.logger';
import { DeviceCredential } from '../src/devices/entities/device-credential.entity';
import { DeviceEnrollment } from '../src/devices/entities/device-enrollment.entity';
import { DEVICE_PRESENCE_UPDATED_EVENT } from '../src/devices/presence/device-presence.service';
import { RemoteSession } from '../src/remote-sessions/entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../src/remote-sessions/enums/remote-session-ended-by.enum';
import {
  ACTIVE_REMOTE_SESSION_STATUSES,
  RemoteSessionStatus,
} from '../src/remote-sessions/enums/remote-session-status.enum';
import { REMOTE_SESSION_CLOSED_EVENT } from '../src/remote-sessions/remote-sessions.service';
import { SupportRequest } from '../src/support-requests/entities/support-request.entity';
import { SupportRequestStatus } from '../src/support-requests/enums/support-request-status.enum';
import {
  SUPPORT_REQUEST_QUEUE_UPDATED_EVENT,
  SUPPORT_REQUEST_UPDATED_EVENT,
} from '../src/support-requests/support-requests.service';
import { parkTransactions } from './support/park-transaction';
import {
  EnrolledDevice,
  REVOCATION_USER_JWT_SECRET,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
  waitFor,
} from './support/revocation-app';

/**
 * Eliminacion administrativa de usuarios (`DELETE /auth/users/:id`) y de
 * dispositivos (`DELETE /devices/:id`) con los modulos de produccion,
 * PostgreSQL real (esquema temporal) y clientes Socket.IO reales.
 *
 * Las carreras se reproducen de forma DETERMINISTA: una transaccion real se
 * detiene en un trigger (`parkTransactions`) o una fila queda bloqueada por la
 * prueba, y la otra operacion llega a su lock antes de soltarla.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

const PASSWORD = 'Abc12345';

/** Lo que imprimiria `SafeConsoleLogger` en todos los niveles, guardado. */
class RecordingLogger extends SafeConsoleLogger {
  readonly lines: string[] = [];

  protected printMessages(
    messages: unknown[],
    context = '',
    logLevel: LogLevel = 'log',
    _writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
  ): void {
    for (const message of messages)
      this.lines.push(
        `${logLevel} [${context}] ${String(this.stringifyMessage(message, logLevel))}`,
      );

    if (errorStack !== undefined) this.lines.push(inspect(errorStack));
  }

  protected printStackTrace(stack: string): void {
    if (stack) this.lines.push(stack);
  }
}

describe('eliminacion administrativa de usuarios y dispositivos (PostgreSQL + Socket.IO)', () => {
  let rc: RevocationApp;
  let recorder: RecordingLogger;
  let admin: Technician;
  const cleanups: Array<() => Promise<void> | void> = [];

  const userJwt = new JwtService({
    secret: REVOCATION_USER_JWT_SECRET,
    signOptions: { expiresIn: '1h' },
  });

  beforeAll(async () => {
    rc = await startRevocationApp();
    recorder = new RecordingLogger({ colors: false });
    rc.app.useLogger(recorder);
  });

  beforeEach(async () => {
    await rc.dataSource.query(
      `TRUNCATE "${rc.schema}"."users", "${rc.schema}"."devices" CASCADE`,
    );
    recorder.lines.length = 0;
    admin = await rc.seedTechnician([ValidRoles.admin]);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    rc.closeClients();
    await settle(100);
  });

  afterAll(() => rc?.close());

  // ---------------------------------------------------------------------------
  // Utilidades
  // ---------------------------------------------------------------------------

  const users = () => rc.dataSource.getRepository(User);
  const requests = () => rc.dataSource.getRepository(SupportRequest);

  const as = (pending: request.Test, token: string) =>
    pending.set('Authorization', `Bearer ${token}`);

  /** Peticiones que se envian YA (supertest es perezoso hasta el `then`). */
  const deleteUser = (id: string, token = admin.token) =>
    as(request(rc.http).delete(`/auth/users/${id}`), token).then((r) => r);

  const deleteDevice = (id: string, token = admin.token) =>
    as(request(rc.http).delete(`/devices/${id}`), token).then((r) => r);

  const clientAddress = () =>
    `198.19.${randomInt(0, 256)}.${randomInt(0, 256)}`;

  const login = (email: string, password = PASSWORD) =>
    request(rc.http)
      .post('/auth/login')
      .set('X-Forwarded-For', clientAddress())
      .send({ email, password })
      .then((r) => r);

  /** Cuenta que ademas puede iniciar sesion con `PASSWORD`. */
  const seedAccount = async (
    roles: ValidRoles[] = [ValidRoles.tecnico],
    fullName = 'Ana Tecnica',
  ): Promise<Technician & { email: string }> => {
    const email = `cuenta-${randomUUID()}@acme.com`;
    const user = await users().save(
      users().create({
        email,
        password: hashPassword(PASSWORD),
        fullName,
        roles,
        isActive: true,
      }),
    );

    return { user, email, token: userJwt.sign({ id: user.id }) };
  };

  const connectedDevice = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectDevice(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await waitFor(
      () => socket.received('device:connected').length > 0,
      'device:connected',
    );
    return socket;
  };

  const connectedConsole = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectTechnician(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await settle(50);
    return socket;
  };

  const seedRequest = (
    deviceId: string,
    status: SupportRequestStatus,
    technicianId: string | null = null,
  ): Promise<SupportRequest> =>
    requests().save(
      requests().create({
        deviceId,
        technicianId,
        status,
        assignedAt: technicianId ? new Date() : null,
        respondedAt:
          status === SupportRequestStatus.ACCEPTED ? new Date() : null,
        closedAt: null,
      }),
    );

  /** Una asistencia completa y cerrada por el tecnico: historial. */
  const closedAssistance = async (
    technician: Technician,
    tablet: EnrolledDevice,
  ): Promise<string> => {
    const accepted = await rc.seedAcceptedRequest(
      tablet.device.id,
      technician.user.id,
    );
    const sessionId = await rc.createSession(technician, accepted.id);

    await as(
      request(rc.http).post(`/remote-sessions/${sessionId}/close`),
      technician.token,
    ).expect(200);

    return sessionId;
  };

  /** Hace fallar toda escritura de `column` en `table`: para probar el rollback. */
  const failWrites = async (
    table: 'users' | 'devices',
    column: string,
  ): Promise<void> => {
    const name = `fail_${table}_${randomInt(0, 1_000_000)}`;
    const fn = `"${rc.schema}"."${name}"`;

    await rc.dataSource.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'fallo inyectado por la prueba';
      END $$`);
    await rc.dataSource.query(`
      CREATE TRIGGER "${name}" BEFORE UPDATE OF "${column}"
        ON "${rc.schema}"."${table}" FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

    cleanups.push(async () => {
      await rc.dataSource.query(
        `DROP TRIGGER IF EXISTS "${name}" ON "${rc.schema}"."${table}"`,
      );
      await rc.dataSource.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    });
  };

  /** Detiene en `table.column` la proxima transaccion que lo escriba. */
  const park = async (table: 'users' | 'devices', column = 'deletedAt') => {
    const parked = await parkTransactions(rc, table, column);

    cleanups.push(async () => {
      await parked.release();
      await parked.drop();
    });

    return parked;
  };

  const waitForLockWaiters = (count: number, description: string) =>
    waitFor(async () => (await rc.lockWaiters()) >= count, description);

  const loggedText = () => recorder.lines.join('\n');

  // ===========================================================================
  // DELETE /auth/users/:id
  // ===========================================================================

  describe('DELETE /auth/users/:id', () => {
    it('solo un admin: tecnico, sales y user 403; dispositivo y sin token 401; la cuenta no cambia', async () => {
      const target = await seedAccount();

      for (const roles of [
        [ValidRoles.tecnico],
        [ValidRoles.sales],
        [ValidRoles.user],
      ]) {
        const caller = await rc.seedTechnician(roles);
        expect((await deleteUser(target.user.id, caller.token)).status).toBe(
          403,
        );
      }

      const tablet = await rc.enrollDevice();
      expect((await deleteUser(target.user.id, tablet.token)).status).toBe(401);
      expect(
        (await request(rc.http).delete(`/auth/users/${target.user.id}`)).status,
      ).toBe(401);

      const row = await users().findOneByOrFail({ id: target.user.id });
      expect(row.deletedAt).toBeNull();
      expect(row.isActive).toBe(true);
      expect((await login(target.email)).status).toBe(200);
    });

    it('UUID invalido 400; inexistente 404 con el cuerpo exacto', async () => {
      expect((await deleteUser('no-es-un-uuid')).status).toBe(400);

      const missing = await deleteUser(randomUUID());

      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({
        statusCode: 404,
        code: 'USER_NOT_FOUND',
        message: 'User not found',
        error: 'Not Found',
      });
    });

    it('elimina a un tecnico conectado con una asistencia viva: 204 y todo queda revocado, cerrado y en el historial', async () => {
      const technician = await seedAccount();
      const tablet = await rc.enrollDevice();
      const tabletSocket = await connectedDevice(tablet.token);

      // Historial: una asistencia ya cerrada, y despues una viva.
      const historicalId = await closedAssistance(technician, tablet);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const liveId = await rc.createSession(technician, accepted.id);

      // Una solicitud de otra tablet asignada a el, sin sesion, y una ajena en espera.
      const otherTablet = await rc.enrollDevice();
      const assigned = await seedRequest(
        otherTablet.device.id,
        SupportRequestStatus.ASSIGNED,
        technician.user.id,
      );
      const thirdTablet = await rc.enrollDevice();
      const waiting = await seedRequest(
        thirdTablet.device.id,
        SupportRequestStatus.WAITING,
      );

      const console = await connectedConsole(technician.token);
      const before = await users().findOneByOrFail({ id: technician.user.id });
      // Solo los eventos de la eliminacion (no el cierre de la historica).
      tabletSocket.events.clear();

      const response = await deleteUser(technician.user.id);

      expect(response.status).toBe(204);
      expect(response.text).toBe('');

      // Sockets: el tecnico fuera; la tablet supo del cierre y sigue conectada.
      expect(await console.disconnected).toBe('io server disconnect');
      await waitFor(
        () => tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT).length > 0,
        'remote-session:closed en la tablet',
      );
      expect(tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
        expect.objectContaining({
          remoteSessionId: liveId,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        }),
      ]);
      expect(tabletSocket.client.connected).toBe(true);

      // La fila se conserva, eliminada.
      const row = await users()
        .createQueryBuilder('account')
        .addSelect('account.password')
        .where('account.id = :id', { id: technician.user.id })
        .getOneOrFail();
      expect(row.deletedAt).toBeInstanceOf(Date);
      expect(row.isActive).toBe(false);
      expect(row.tokenVersion).toBe(before.tokenVersion + 1);
      expect(row.password).toBe(DELETED_ACCOUNT_PASSWORD);
      expect(row.email).toBe(technician.email);
      expect(row.fullName).toBe('Ana Tecnica');

      // Sesion viva CLOSED por SYSTEM, su solicitud COMPLETED.
      const live = await rc.sessionRow(liveId);
      expect(live.status).toBe(RemoteSessionStatus.CLOSED);
      expect(live.endedBy).toBe(RemoteSessionEndedBy.SYSTEM);
      expect((await rc.requestRow(accepted.id)).status).toBe(
        SupportRequestStatus.COMPLETED,
      );

      // La asignada sin sesion: CANCELLED, conservando quien la tenia.
      const cancelled = await rc.requestRow(assigned.id);
      expect(cancelled.status).toBe(SupportRequestStatus.CANCELLED);
      expect(cancelled.closedAt).toBeInstanceOf(Date);
      expect(cancelled.technicianId).toBe(technician.user.id);
      expect(cancelled.assignedAt).toEqual(assigned.assignedAt);

      // La ajena no se toca.
      expect((await rc.requestRow(waiting.id)).status).toBe(
        SupportRequestStatus.WAITING,
      );

      // Ningun acceso: REST, login, handshake.
      await as(
        request(rc.http).get('/auth/check-status'),
        technician.token,
      ).expect(401);
      expect((await login(technician.email)).status).toBe(401);
      const late = rc.connectTechnician(technician.token);
      expect(await late.outcome).toEqual(
        expect.objectContaining({ connected: false }),
      );

      // Para la API ya no existe.
      const list = await as(
        request(rc.http).get('/auth/users'),
        admin.token,
      ).expect(200);
      expect(
        (list.body as { items: Array<{ id: string }> }).items.map(
          ({ id }) => id,
        ),
      ).not.toContain(technician.user.id);
      for (const call of [
        as(
          request(rc.http).patch(`/auth/users/${technician.user.id}`),
          admin.token,
        ).send({ isActive: true }),
        as(
          request(rc.http).patch(`/auth/users/${technician.user.id}/password`),
          admin.token,
        ).send({ newPassword: 'NuevaClave2026' }),
        as(
          request(rc.http).delete(`/auth/users/${technician.user.id}`),
          admin.token,
        ),
      ]) {
        const refused = await call;
        expect(refused.status).toBe(404);
        expect((refused.body as { code: string }).code).toBe('USER_NOT_FOUND');
      }

      // Pero el historial sigue entero, con su nombre.
      const history = await as(
        request(rc.http).get(
          `/remote-sessions/history?technicianId=${technician.user.id}`,
        ),
        admin.token,
      ).expect(200);
      const items = (
        history.body as {
          items: Array<{
            id: string;
            technician: { id: string; name: string };
          }>;
        }
      ).items;
      expect(items.map(({ id }) => id).sort()).toEqual(
        [historicalId, liveId].sort(),
      );
      for (const item of items)
        expect(item.technician).toEqual({
          id: technician.user.id,
          name: 'Ana Tecnica',
        });

      // Log: quien, sobre quien, que se cerro. Sin email, nombre ni token.
      const logged = loggedText();
      expect(logged).toContain(
        `User ${technician.user.id} deleted by admin ${admin.user.id}`,
      );
      expect(logged).toContain(liveId);
      expect(logged).toContain(assigned.id);
      for (const secret of [
        technician.email,
        technician.token,
        admin.token,
        PASSWORD,
      ])
        expect(logged).not.toContain(secret);
    });

    it('su propia cuenta: 409 USER_SELF_DELETION, nada cambia y su token sigue valiendo', async () => {
      const response = await deleteUser(admin.user.id);

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        statusCode: 409,
        code: 'USER_SELF_DELETION',
        message: 'An administrator cannot delete their own account',
        error: 'Conflict',
      });

      const row = await users().findOneByOrFail({ id: admin.user.id });
      expect(row.deletedAt).toBeNull();
      expect(row.isActive).toBe(true);
      await as(request(rc.http).get('/auth/check-status'), admin.token).expect(
        200,
      );
    });

    it('el email queda libre para una cuenta nueva, que inicia sesion; la eliminada conserva el suyo', async () => {
      const register = (email: string) =>
        as(request(rc.http).post('/auth/register'), admin.token).send({
          email,
          password: PASSWORD,
          fullName: 'Persona Repetida',
          roles: [ValidRoles.tecnico],
        });

      const email = `repetido-${randomUUID()}@acme.com`;
      const first = await register(email).expect(201);
      const firstId = (first.body as { id: string }).id;

      // Mientras existe, el email esta ocupado.
      expect((await register(email)).body).toEqual(
        expect.objectContaining({ code: 'USER_EMAIL_TAKEN' }),
      );

      expect((await deleteUser(firstId)).status).toBe(204);

      const second = await register(email).expect(201);
      const secondId = (second.body as { id: string }).id;
      expect(secondId).not.toBe(firstId);

      const loggedIn = await login(email);
      expect(loggedIn.status).toBe(200);
      expect((loggedIn.body as { id: string }).id).toBe(secondId);

      const rows = await users().find({ where: { email } });
      expect(
        rows.map((row) => [row.id, row.deletedAt === null]).sort(),
      ).toEqual(
        [
          [firstId, false],
          [secondId, true],
        ].sort(),
      );

      // PostgreSQL impide dos cuentas VIVAS con el mismo email.
      await expect(
        rc.dataSource.query(
          `UPDATE "${rc.schema}"."users" SET "deletedAt" = NULL, "isActive" = false WHERE id = $1`,
          [firstId],
        ),
      ).rejects.toThrow(/IDX_users_email_live/);
    });

    it('PostgreSQL no admite una cuenta eliminada y activa (CHECK)', async () => {
      const target = await seedAccount();

      await expect(
        rc.dataSource.query(
          `UPDATE "${rc.schema}"."users" SET "deletedAt" = now() WHERE id = $1`,
          [target.user.id],
        ),
      ).rejects.toThrow(/CHK_users_deleted_inactive/);
    });

    it('dos eliminaciones simultaneas de la misma cuenta: una 204, la otra 404', async () => {
      const target = await seedAccount();
      const parked = await park('users');

      const first = deleteUser(target.user.id);
      await waitForLockWaiters(1, 'la primera eliminacion detenida');

      const second = deleteUser(target.user.id);
      // La segunda espera el lock del conjunto de administradores.
      await waitForLockWaiters(2, 'la segunda esperando');

      await parked.release();

      expect((await first).status).toBe(204);
      const late = await second;
      expect(late.status).toBe(404);
      expect((late.body as { code: string }).code).toBe('USER_NOT_FOUND');
      expect(
        await users().count({
          where: { id: target.user.id, deletedAt: Not(IsNull()) },
        }),
      ).toBe(1);
    });

    it('dos admins se eliminan el uno al otro a la vez: uno 204, el otro 401; queda un admin activo', async () => {
      const other = await rc.seedTechnician([ValidRoles.admin]);
      const parked = await park('users');

      const first = deleteUser(other.user.id, admin.token);
      await waitForLockWaiters(1, 'la primera eliminacion detenida');

      const second = deleteUser(admin.user.id, other.token);
      await waitForLockWaiters(2, 'la segunda esperando');

      await parked.release();

      expect((await first).status).toBe(204);
      expect((await second).status).toBe(401);

      const activeAdmins = await users()
        .createQueryBuilder('account')
        .where('account.isActive')
        .andWhere(':admin = ANY(account.roles)', { admin: ValidRoles.admin })
        .andWhere('account.deletedAt IS NULL')
        .getMany();
      expect(activeAdmins.map(({ id }) => id)).toEqual([admin.user.id]);
    });

    it('eliminar y desactivar a dos administradores DISTINTOS se serializan por el lock del conjunto', async () => {
      const second = await rc.seedTechnician([ValidRoles.admin]);
      const doomed = await rc.seedTechnician([ValidRoles.admin]);
      const deactivated = await rc.seedTechnician([ValidRoles.admin]);
      const parked = await park('users');

      // admin elimina a `doomed`: filas {admin, doomed}.
      const deletion = deleteUser(doomed.user.id, admin.token);
      await waitForLockWaiters(1, 'la eliminacion detenida');

      // `second` desactiva a `deactivated`: filas {second, deactivated}, que
      // nadie tiene bloqueadas. Aun asi espera: el lock del conjunto.
      const deactivation = as(
        request(rc.http).patch(`/auth/users/${deactivated.user.id}`),
        second.token,
      )
        .send({ isActive: false })
        .then((r) => r);
      await waitForLockWaiters(2, 'la desactivacion esperando');
      await settle(100);

      expect(
        (await users().findOneByOrFail({ id: deactivated.user.id })).isActive,
      ).toBe(true);

      await parked.release();

      expect((await deletion).status).toBe(204);
      expect((await deactivation).status).toBe(200);
      expect(
        (await users().findOneByOrFail({ id: deactivated.user.id })).isActive,
      ).toBe(false);
    });

    it('una sesion que el tecnico estaba creando espera a la eliminacion y responde 401: no queda nada vivo', async () => {
      const technician = await seedAccount();
      const tablet = await rc.enrollDevice();
      await connectedDevice(tablet.token);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const parked = await park('users');

      const deletion = deleteUser(technician.user.id);
      await waitForLockWaiters(1, 'la eliminacion detenida');

      const creation = as(
        request(rc.http).post('/remote-sessions'),
        technician.token,
      )
        .send({ supportRequestId: accepted.id })
        .then((r) => r);
      await waitForLockWaiters(2, 'la creacion esperando la fila del tecnico');

      await parked.release();

      expect((await deletion).status).toBe(204);
      expect((await creation).status).toBe(401);
      expect(
        await rc.dataSource.getRepository(RemoteSession).count({
          where: {
            technicianId: technician.user.id,
            status: In([...ACTIVE_REMOTE_SESSION_STATUSES]),
          },
        }),
      ).toBe(0);
      expect((await rc.requestRow(accepted.id)).status).toBe(
        SupportRequestStatus.CANCELLED,
      );
    });

    it('rollback: si la transaccion falla, la cuenta, su sesion, sus solicitudes y sus sockets quedan como estaban', async () => {
      const technician = await seedAccount();
      const tablet = await rc.enrollDevice();
      await connectedDevice(tablet.token);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const liveId = await rc.createSession(technician, accepted.id);
      const otherTablet = await rc.enrollDevice();
      const assigned = await seedRequest(
        otherTablet.device.id,
        SupportRequestStatus.ASSIGNED,
        technician.user.id,
      );
      const console = await connectedConsole(technician.token);

      await failWrites('users', 'deletedAt');

      const response = await deleteUser(technician.user.id);

      expect(response.status).toBe(500);
      expect(response.body).not.toHaveProperty('code');

      const row = await users().findOneByOrFail({ id: technician.user.id });
      expect(row.deletedAt).toBeNull();
      expect(row.isActive).toBe(true);
      expect(row.tokenVersion).toBe(0);
      expect((await rc.sessionRow(liveId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
      expect((await rc.requestRow(accepted.id)).status).toBe(
        SupportRequestStatus.ACCEPTED,
      );
      expect((await rc.requestRow(assigned.id)).status).toBe(
        SupportRequestStatus.ASSIGNED,
      );
      await settle(100);
      expect(console.client.connected).toBe(true);
      await as(
        request(rc.http).get('/auth/check-status'),
        technician.token,
      ).expect(200);
    });

    describe('el conjunto de cuentas, contado por PostgreSQL', () => {
      it('LAST_ACTIVE_ADMIN: no cuentan los inactivos, los eliminados ni los que no son admin', async () => {
        const inactiveAdmin = await rc.seedTechnician([ValidRoles.admin]);
        const deletedAdmin = await rc.seedTechnician([ValidRoles.admin]);
        const technician = await rc.seedTechnician([ValidRoles.tecnico]);
        await users().update(
          { id: inactiveAdmin.user.id },
          { isActive: false },
        );
        await users().update(
          { id: deletedAdmin.user.id },
          { isActive: false, deletedAt: new Date() },
        );

        await rc.dataSource.transaction(async (manager) => {
          expect(await countRemainingAccounts(manager, admin.user.id)).toEqual({
            accounts: 2,
            activeAdministrators: 0,
          });

          const target = await manager.findOneByOrFail(User, {
            id: admin.user.id,
          });

          await expect(
            assertAccountsRemain(manager, target, AccountRemoval.DELETION),
          ).rejects.toBeInstanceOf(LastActiveAdminException);
          await expect(
            assertAccountsRemain(manager, target, AccountRemoval.DEACTIVATION),
          ).rejects.toBeInstanceOf(LastActiveAdminException);

          // Quitar al tecnico no deja el sistema sin admin activo.
          await expect(
            assertAccountsRemain(
              manager,
              await manager.findOneByOrFail(User, {
                id: technician.user.id,
              }),
              AccountRemoval.DELETION,
            ),
          ).resolves.toBeUndefined();
        });
      });

      it('LAST_USER: las cuentas eliminadas no cuentan', async () => {
        const only = await rc.seedTechnician([ValidRoles.user]);
        await users().update(
          { id: admin.user.id },
          { isActive: false, deletedAt: new Date() },
        );

        await rc.dataSource.transaction(async (manager) => {
          const target = await manager.findOneByOrFail(User, {
            id: only.user.id,
          });

          await expect(
            assertAccountsRemain(manager, target, AccountRemoval.DELETION),
          ).rejects.toBeInstanceOf(LastUserException);
          // Desactivarla no la quita del sistema.
          await expect(
            assertAccountsRemain(manager, target, AccountRemoval.DEACTIVATION),
          ).resolves.toBeUndefined();
        });
      });
    });
  });

  // ===========================================================================
  // DELETE /devices/:id
  // ===========================================================================

  describe('DELETE /devices/:id', () => {
    const enrollmentCode = async (deviceId: string): Promise<string> => {
      const response = await as(
        request(rc.http).post(`/devices/${deviceId}/enrollment`),
        admin.token,
      ).expect(201);

      return (response.body as { enrollmentCode: string }).enrollmentCode;
    };

    const activate = (publicId: string, code: string) =>
      request(rc.http)
        .post('/device-enrollment/activate')
        .set('X-Forwarded-For', clientAddress())
        .send({ publicId, code })
        .then((r) => r);

    const deviceLogin = (deviceId: string, deviceSecret: string) =>
      request(rc.http)
        .post('/device-auth/login')
        .set('X-Forwarded-For', clientAddress())
        .send({ deviceId, deviceSecret })
        .then((r) => r);

    it('solo un admin: tecnico y sales 403; dispositivo y sin token 401; UUID invalido 400; inexistente 404', async () => {
      const tablet = await rc.enrollDevice();

      for (const roles of [[ValidRoles.tecnico], [ValidRoles.sales]]) {
        const caller = await rc.seedTechnician(roles);
        expect(
          (await deleteDevice(tablet.device.id, caller.token)).status,
        ).toBe(403);
      }
      expect((await deleteDevice(tablet.device.id, tablet.token)).status).toBe(
        401,
      );
      expect(
        (await request(rc.http).delete(`/devices/${tablet.device.id}`)).status,
      ).toBe(401);
      expect((await deleteDevice('no-es-un-uuid')).status).toBe(400);

      const missing = await deleteDevice(randomUUID());
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({
        statusCode: 404,
        code: 'DEVICE_NOT_FOUND',
        message: 'Device not found',
        error: 'Not Found',
      });

      expect((await rc.deviceRow(tablet.device.id)).deletedAt).toBeNull();
    });

    it('tablet conectada sin asistencia: 204, desconectada, credencial y codigo muertos, solicitud cancelada', async () => {
      const technician = await rc.seedTechnician();
      const tablet = await rc.enrollDevice();
      const tabletSocket = await connectedDevice(tablet.token);
      const console = await connectedConsole(technician.token);
      const code = await enrollmentCode(tablet.device.id);

      // La tablet pidio asistencia (WAITING en la cola comun).
      const created = await as(
        request(rc.http).post('/support-requests'),
        tablet.token,
      ).expect(201);
      const waitingId = (created.body as { id: string }).id;
      await waitFor(
        () => console.received(SUPPORT_REQUEST_QUEUE_UPDATED_EVENT).length > 0,
        'alta en la cola',
      );
      console.events.clear();

      const response = await deleteDevice(tablet.device.id);

      expect(response.status).toBe(204);
      expect(response.text).toBe('');

      // Desconectada, y las consolas lo ven: presencia y cola.
      expect(await tabletSocket.disconnected).toBe('io server disconnect');
      await waitFor(
        () =>
          console.received(DEVICE_PRESENCE_UPDATED_EVENT).length > 0 &&
          console.received(SUPPORT_REQUEST_QUEUE_UPDATED_EVENT).length > 0,
        'presencia y cola',
      );
      expect(console.received(SUPPORT_REQUEST_QUEUE_UPDATED_EVENT)).toEqual([
        { supportRequestId: waitingId },
      ]);

      // Fila conservada, eliminada e inactiva; credencial y codigos revocados.
      const row = await rc.deviceRow(tablet.device.id);
      expect(row.deletedAt).toBeInstanceOf(Date);
      expect(row.isActive).toBe(false);
      expect(
        await rc.dataSource.getRepository(DeviceCredential).count({
          where: { deviceId: tablet.device.id, revokedAt: IsNull() },
        }),
      ).toBe(0);
      expect(
        await rc.dataSource.getRepository(DeviceEnrollment).count({
          where: {
            deviceId: tablet.device.id,
            usedAt: IsNull(),
            revokedAt: IsNull(),
          },
        }),
      ).toBe(0);

      const cancelled = await rc.requestRow(waitingId);
      expect(cancelled.status).toBe(SupportRequestStatus.CANCELLED);
      expect(cancelled.closedAt).toBeInstanceOf(Date);

      // Nada de lo que tenia la tablet vuelve a autenticar.
      const relogin = await deviceLogin(tablet.device.id, tablet.deviceSecret);
      expect(relogin.status).toBe(401);
      expect((relogin.body as { code: string }).code).toBe(
        'DEVICE_CREDENTIAL_REJECTED',
      );
      await as(
        request(rc.http).get('/device-auth/check-status'),
        tablet.token,
      ).expect(401);
      const late = rc.connectDevice(tablet.token);
      expect(await late.outcome).toEqual({
        connected: false,
        code: 'DEVICE_AUTH_UNAUTHORIZED',
        message: 'Unauthorized',
      });
      expect((await activate(tablet.device.publicId, code)).status).toBe(401);

      // Para la API administrativa ya no existe.
      const list = await as(
        request(rc.http).get('/devices'),
        admin.token,
      ).expect(200);
      expect(
        (list.body as Array<{ id: string }>).map(({ id }) => id),
      ).not.toContain(tablet.device.id);
      for (const call of [
        as(request(rc.http).get(`/devices/${tablet.device.id}`), admin.token),
        as(
          request(rc.http).patch(`/devices/${tablet.device.id}`),
          admin.token,
        ).send({ isActive: true }),
        as(
          request(rc.http).post(`/devices/${tablet.device.id}/enrollment`),
          admin.token,
        ),
        as(
          request(rc.http).delete(`/devices/${tablet.device.id}`),
          admin.token,
        ),
      ]) {
        const refused = await call;
        expect(refused.status).toBe(404);
        expect((refused.body as { code: string }).code).toBe(
          'DEVICE_NOT_FOUND',
        );
      }

      // Log: quien, que dispositivo, que solicitud. Sin secreto ni codigo.
      const logged = loggedText();
      expect(logged).toContain(
        `Device ${tablet.device.id} deleted by admin ${admin.user.id}`,
      );
      expect(logged).toContain(waitingId);
      for (const secret of [
        tablet.deviceSecret,
        tablet.token,
        code,
        admin.token,
      ])
        expect(logged).not.toContain(secret);
    });

    it('PostgreSQL no admite un dispositivo eliminado y activo (CHECK)', async () => {
      const tablet = await rc.enrollDevice();

      await expect(
        rc.dataSource.query(
          `UPDATE "${rc.schema}"."devices" SET "deletedAt" = now() WHERE id = $1`,
          [tablet.device.id],
        ),
      ).rejects.toThrow(/CHK_devices_deleted_inactive/);
    });

    it('con una asistencia CONNECTING o ACTIVE: 409 DEVICE_ACTIVE_ASSISTANCE y nada cambia; cerrada, se elimina y el historial queda', async () => {
      const technician = await rc.seedTechnician();
      const tablet = await rc.enrollDevice();
      const tabletSocket = await connectedDevice(tablet.token);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const sessionId = await rc.createSession(technician, accepted.id);
      await enrollmentCode(tablet.device.id);

      for (const status of ACTIVE_REMOTE_SESSION_STATUSES) {
        await rc.dataSource
          .getRepository(RemoteSession)
          .update({ id: sessionId }, { status });

        const refused = await deleteDevice(tablet.device.id);

        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({
          statusCode: 409,
          code: 'DEVICE_ACTIVE_ASSISTANCE',
          message:
            'The device has a remote assistance in progress; end it before deleting the device',
          error: 'Conflict',
        });
      }

      // Nada cambio: activo, conectado, con su credencial y su codigo.
      const row = await rc.deviceRow(tablet.device.id);
      expect(row.deletedAt).toBeNull();
      expect(row.isActive).toBe(true);
      expect(tabletSocket.client.connected).toBe(true);
      expect(
        (await deviceLogin(tablet.device.id, tablet.deviceSecret)).status,
      ).toBe(200);
      expect(
        await rc.dataSource.getRepository(DeviceEnrollment).count({
          where: { deviceId: tablet.device.id, revokedAt: IsNull() },
        }),
      ).toBe(1);
      expect((await rc.sessionRow(sessionId)).status).toBe(
        RemoteSessionStatus.ACTIVE,
      );

      // El tecnico termina la asistencia: ahora si.
      await as(
        request(rc.http).post(`/remote-sessions/${sessionId}/close`),
        technician.token,
      ).expect(200);

      expect((await deleteDevice(tablet.device.id)).status).toBe(204);

      // El historial conserva la asistencia con el dispositivo tal como era.
      const history = await as(
        request(rc.http).get(
          `/remote-sessions/history?deviceId=${tablet.device.id}`,
        ),
        admin.token,
      ).expect(200);
      expect(
        (
          history.body as {
            items: Array<{
              id: string;
              device: { id: string; publicId: string; name: string | null };
            }>;
          }
        ).items,
      ).toEqual([
        expect.objectContaining({
          id: sessionId,
          device: {
            id: tablet.device.id,
            publicId: tablet.device.publicId,
            name: tablet.device.name,
            alias: null,
          },
        }),
      ]);

      // Y sus solicitudes siguen en el listado de los tecnicos.
      const listed = await as(
        request(rc.http).get('/support-requests'),
        technician.token,
      ).expect(200);
      expect(listed.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: accepted.id,
            status: SupportRequestStatus.COMPLETED,
            device: expect.objectContaining({
              publicId: tablet.device.publicId,
            }) as unknown,
          }),
        ]),
      );
    });

    it('solicitud ya asignada: queda CANCELLED y su tecnico recibe support-request:updated', async () => {
      const technician = await rc.seedTechnician();
      const tablet = await rc.enrollDevice();
      const assigned = await seedRequest(
        tablet.device.id,
        SupportRequestStatus.ACCEPTED,
        technician.user.id,
      );
      const console = await connectedConsole(technician.token);

      expect((await deleteDevice(tablet.device.id)).status).toBe(204);

      await waitFor(
        () => console.received(SUPPORT_REQUEST_UPDATED_EVENT).length > 0,
        'support-request:updated',
      );
      expect(console.received(SUPPORT_REQUEST_UPDATED_EVENT)).toEqual([
        { supportRequestId: assigned.id },
      ]);
      expect(console.received(SUPPORT_REQUEST_QUEUE_UPDATED_EVENT)).toEqual([]);

      const row = await rc.requestRow(assigned.id);
      expect(row.status).toBe(SupportRequestStatus.CANCELLED);
      expect(row.technicianId).toBe(technician.user.id);
      expect(row.respondedAt).toEqual(assigned.respondedAt);
    });

    it('duplicado: eliminarlo no toca al original ni a su tablet', async () => {
      const technician = await rc.seedTechnician();
      const original = await rc.enrollDevice();
      const originalSocket = await connectedDevice(original.token);
      const duplicate = await rc.enrollDevice();
      const duplicateSocket = await connectedDevice(duplicate.token);
      const originalHistory = await closedAssistance(technician, original);
      const duplicateHistory = await closedAssistance(technician, duplicate);

      expect((await deleteDevice(duplicate.device.id)).status).toBe(204);

      expect(await duplicateSocket.disconnected).toBe('io server disconnect');
      await settle(150);
      expect(originalSocket.client.connected).toBe(true);

      const originalRow = await rc.deviceRow(original.device.id);
      expect(originalRow.deletedAt).toBeNull();
      expect(originalRow.isActive).toBe(true);
      expect(
        (await deviceLogin(original.device.id, original.deviceSecret)).status,
      ).toBe(200);
      expect(
        await rc.dataSource.getRepository(DeviceCredential).count({
          where: { deviceId: original.device.id, revokedAt: IsNull() },
        }),
      ).toBe(1);

      const list = await as(
        request(rc.http).get('/devices'),
        admin.token,
      ).expect(200);
      expect((list.body as Array<{ id: string }>).map(({ id }) => id)).toEqual([
        original.device.id,
      ]);

      // Las dos historias siguen ahi.
      const sessions = await rc.dataSource
        .getRepository(RemoteSession)
        .find({ select: { id: true } });
      expect(sessions.map(({ id }) => id).sort()).toEqual(
        [originalHistory, duplicateHistory].sort(),
      );
    });

    it.each([
      ['la creacion de la sesion llega antes al dispositivo', 'creation-first'],
      ['la eliminacion llega antes al dispositivo', 'deletion-first'],
    ])(
      'carrera con una sesion naciendo (%s): la sesion queda creada y el DELETE responde 409',
      async (_label, order) => {
        const technician = await rc.seedTechnician();
        const tablet = await rc.enrollDevice();
        await connectedDevice(tablet.token);
        const accepted = await rc.seedAcceptedRequest(
          tablet.device.id,
          technician.user.id,
        );

        // La prueba retiene la fila del dispositivo: las dos operaciones se
        // ponen en cola detras, en el orden elegido.
        const holder: QueryRunner = rc.dataSource.createQueryRunner();
        await holder.connect();
        await holder.startTransaction();
        cleanups.push(async () => {
          if (holder.isTransactionActive) await holder.rollbackTransaction();
          if (!holder.isReleased) await holder.release();
        });
        await holder.query(
          `SELECT 1 FROM "${rc.schema}"."devices" WHERE id = $1 FOR NO KEY UPDATE`,
          [tablet.device.id],
        );

        const create = () =>
          as(request(rc.http).post('/remote-sessions'), technician.token)
            .send({ supportRequestId: accepted.id })
            .then((r) => r);

        let creation: Promise<request.Response>;
        let deletion: Promise<request.Response>;

        if (order === 'creation-first') {
          creation = create();
          await waitForLockWaiters(1, 'la creacion esperando el dispositivo');
          deletion = deleteDevice(tablet.device.id);
        } else {
          deletion = deleteDevice(tablet.device.id);
          await waitForLockWaiters(
            1,
            'la eliminacion esperando el dispositivo',
          );
          creation = create();
        }
        await waitForLockWaiters(2, 'las dos esperando');

        await holder.rollbackTransaction();
        await holder.release();

        expect((await creation).status).toBe(201);
        const refused = await deletion;
        expect(refused.status).toBe(409);
        expect((refused.body as { code: string }).code).toBe(
          'DEVICE_ACTIVE_ASSISTANCE',
        );

        const row = await rc.deviceRow(tablet.device.id);
        expect(row.deletedAt).toBeNull();
        expect(row.isActive).toBe(true);
        expect((await rc.requestRow(accepted.id)).status).toBe(
          SupportRequestStatus.ACCEPTED,
        );
      },
    );

    it('dos eliminaciones simultaneas del mismo dispositivo: una 204, la otra 404', async () => {
      const tablet = await rc.enrollDevice();
      const parked = await park('devices');

      const first = deleteDevice(tablet.device.id);
      await waitForLockWaiters(1, 'la primera eliminacion detenida');

      const second = deleteDevice(tablet.device.id);
      await waitForLockWaiters(2, 'la segunda esperando la fila');

      await parked.release();

      expect((await first).status).toBe(204);
      const late = await second;
      expect(late.status).toBe(404);
      expect((late.body as { code: string }).code).toBe('DEVICE_NOT_FOUND');
    });

    it('la eliminacion llega antes: la sesion que se estaba creando responde 409 y no queda nada vivo', async () => {
      const technician = await rc.seedTechnician();
      const tablet = await rc.enrollDevice();
      await connectedDevice(tablet.token);
      const accepted = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );
      const parked = await park('devices');

      const deletion = deleteDevice(tablet.device.id);
      await waitForLockWaiters(1, 'la eliminacion detenida');

      const creation = as(
        request(rc.http).post('/remote-sessions'),
        technician.token,
      )
        .send({ supportRequestId: accepted.id })
        .then((r) => r);
      await waitForLockWaiters(2, 'la creacion esperando la solicitud');

      await parked.release();

      expect((await deletion).status).toBe(204);
      expect((await creation).status).toBe(409);
      expect(
        await rc.dataSource
          .getRepository(RemoteSession)
          .count({ where: { deviceId: tablet.device.id } }),
      ).toBe(0);
      expect((await rc.requestRow(accepted.id)).status).toBe(
        SupportRequestStatus.CANCELLED,
      );
    });

    it('la tablet pide asistencia mientras se elimina: espera, responde 401 y no deja ninguna solicitud abierta', async () => {
      const tablet = await rc.enrollDevice();
      const parked = await park('devices');

      const deletion = deleteDevice(tablet.device.id);
      await waitForLockWaiters(1, 'la eliminacion detenida');

      const creation = as(
        request(rc.http).post('/support-requests'),
        tablet.token,
      )
        .send({})
        .then((r) => r);
      await waitForLockWaiters(2, 'el alta esperando el dispositivo');

      await parked.release();

      expect((await deletion).status).toBe(204);
      expect((await creation).status).toBe(401);
      expect(
        await requests().count({ where: { deviceId: tablet.device.id } }),
      ).toBe(0);
    });

    it('rollback: si la transaccion falla, la tablet sigue habilitada, conectada, con su credencial, su codigo y su solicitud', async () => {
      const tablet = await rc.enrollDevice();
      const tabletSocket = await connectedDevice(tablet.token);
      const code = await enrollmentCode(tablet.device.id);
      const waiting = await seedRequest(
        tablet.device.id,
        SupportRequestStatus.WAITING,
      );

      await failWrites('devices', 'deletedAt');

      const response = await deleteDevice(tablet.device.id);

      expect(response.status).toBe(500);
      expect(response.body).not.toHaveProperty('code');

      const row = await rc.deviceRow(tablet.device.id);
      expect(row.deletedAt).toBeNull();
      expect(row.isActive).toBe(true);
      expect((await rc.requestRow(waiting.id)).status).toBe(
        SupportRequestStatus.WAITING,
      );
      expect(
        await rc.dataSource.getRepository(DeviceEnrollment).count({
          where: { deviceId: tablet.device.id, revokedAt: IsNull() },
        }),
      ).toBe(1);
      await settle(100);
      expect(tabletSocket.client.connected).toBe(true);
      expect(
        (await deviceLogin(tablet.device.id, tablet.deviceSecret)).status,
      ).toBe(200);

      // El codigo sigue sirviendo: re-enrola la tablet en el mismo dispositivo.
      expect((await activate(tablet.device.publicId, code)).status).toBe(200);
    });
  });
});
