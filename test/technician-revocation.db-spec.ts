import { config as loadEnv } from 'dotenv';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { In } from 'typeorm';
import { User } from '../src/auth/entities/user.entity';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { hashPassword } from '../src/auth/password';
import {
  USER_REVOCATION_INCOMPLETE,
  USER_SELF_DEACTIVATION,
} from '../src/auth/users/user-administration.errors';
import { RemoteSession } from '../src/remote-sessions/entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../src/remote-sessions/enums/remote-session-ended-by.enum';
import {
  ACTIVE_REMOTE_SESSION_STATUSES,
  RemoteSessionStatus,
} from '../src/remote-sessions/enums/remote-session-status.enum';
import {
  REMOTE_SESSION_CLOSED_EVENT,
  REMOTE_SESSION_CREATED_EVENT,
  RemoteSessionsService,
} from '../src/remote-sessions/remote-sessions.service';
import { IdentityRevocationService } from '../src/revocation/identity-revocation.service';
import { technicianRoom } from '../src/signaling/realtime/technician-realtime.service';
import {
  REMOTE_SESSION_JOIN_EVENT,
  WEBRTC_ANSWER_EVENT,
  WEBRTC_ICE_CANDIDATE_EVENT,
  WEBRTC_OFFER_EVENT,
} from '../src/signaling/signaling.events';
import { SupportRequestStatus } from '../src/support-requests/enums/support-request-status.enum';
import {
  deferred,
  EnrolledDevice,
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
  waitFor,
} from './support/revocation-app';

/**
 * Desactivacion administrativa de tecnicos (`PATCH /auth/users/:id`) frente a
 * operaciones en vuelo.
 *
 * Mismo banco que `revocation.db-spec.ts`: modulos de produccion, PostgreSQL
 * real (esquema temporal) y clientes Socket.IO reales. Las carreras se
 * reproducen de forma DETERMINISTA reteniendo una lectura, la entrada en una
 * room, la transaccion de la desactivacion o una fila con un lock real de
 * PostgreSQL hasta que la otra operacion llego al punto que importa.
 *
 * La propiedad que se comprueba, una vez que el endpoint responde `200`:
 * ningun socket viejo del tecnico tiene acceso a nada, no queda ninguna sesion
 * viva suya, REST lo rechaza, no puede abrir sesiones nuevas, la tablet recibio
 * el cierre y su presencia no cambio.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

const PASSWORD = 'Abc12345';
const SDP_OFFER = 'v=0 offer-de-prueba';
const SDP_ANSWER = 'v=0 answer-de-prueba';
const ICE = {
  candidate: 'candidate:1 1 UDP 2122252543 192.168.1.10 54400 typ host',
  sdpMid: '0',
  sdpMLineIndex: 0,
};

/** `true` solo si el ACK concede algo (`joined` o `delivered`). */
const granted = (ack: unknown, key: 'joined' | 'delivered'): boolean =>
  typeof ack === 'object' &&
  ack !== null &&
  (ack as Record<string, unknown>)[key] === true;

interface Hold {
  reached: Promise<void>;
  release(): void;
}

describe('desactivacion administrativa de tecnicos (PostgreSQL + Socket.IO)', () => {
  let rc: RevocationApp;
  const restorers: Array<() => void | Promise<void>> = [];

  beforeAll(async () => {
    rc = await startRevocationApp();
  });

  afterEach(async () => {
    for (const restore of restorers.splice(0).reverse()) await restore();
    rc.closeClients();
    await settle(100);
  });

  afterAll(async () => {
    await rc?.close();
  });

  // ---------------------------------------------------------------------------
  // Retenciones deterministas
  // ---------------------------------------------------------------------------

  /**
   * Retiene la PROXIMA llamada a `method` del repositorio de `entity` que
   * cumpla `matches`. `after: true` deja que la consulta responda y retiene su
   * resultado (ya vio el estado anterior).
   */
  const holdRepository = <T extends object>(
    entity: new () => T,
    method: 'findOne' | 'findOneBy',
    matches: (options: unknown) => boolean,
  ): Hold => {
    const repository = rc.dataSource.getRepository(entity) as unknown as Record<
      string,
      (options: unknown) => Promise<unknown>
    >;
    const real = repository[method];
    const reached = deferred();
    const gate = deferred();
    let armed = true;

    const spy = jest
      .spyOn(repository, method)
      .mockImplementation(async (options: unknown) => {
        const result = (await real.call(repository, options)) as unknown;

        if (!armed || !matches(options)) return result;

        armed = false;
        reached.resolve();
        await gate.promise;
        return result;
      });

    restorers.push(() => spy.mockRestore());

    return { reached: reached.promise, release: () => gate.resolve() };
  };

  /** Lectura del usuario por la autenticacion (handshake o revalidacion). */
  const holdUserRead = (userId: string): Hold =>
    holdRepository(
      User,
      'findOneBy',
      (options) => (options as { id?: string }).id === userId,
    );

  /** Lectura de la sesion por el signaling (join o relay), ya respondida. */
  const holdSignalingSessionRead = (remoteSessionId: string): Hold =>
    holdRepository(RemoteSession, 'findOne', (options) => {
      const { where, select } = options as {
        where?: { id?: string };
        select?: Record<string, boolean>;
      };

      return (
        where?.id === remoteSessionId &&
        select?.status === true &&
        select?.createdAt === undefined
      );
    });

  /**
   * Retiene la entrada del PROXIMO socket del tecnico en su room personal: el
   * handshake ya termino y el cliente ya recibio el CONNECT, pero el socket
   * todavia no esta donde lo busca el barrido de la revocacion.
   */
  const holdTechnicianRoomJoin = (technicianId: string): Hold => {
    const adapter = rc.io.of('/technicians').adapter;
    type AddAll = typeof adapter.addAll;
    const original: AddAll = (id, rooms) =>
      (adapter.constructor.prototype as { addAll: AddAll }).addAll.call(
        adapter,
        id,
        rooms,
      ) as ReturnType<AddAll>;
    const reached = deferred();
    const gate = deferred();
    let armed = true;

    adapter.addAll = (id, rooms) => {
      if (armed && rooms.has(technicianRoom(technicianId))) {
        armed = false;
        reached.resolve();
        return gate.promise.then(() => original(id, rooms));
      }

      return original(id, rooms);
    };

    restorers.push(() => {
      delete (adapter as { addAll?: AddAll }).addAll;
    });

    return { reached: reached.promise, release: () => gate.resolve() };
  };

  /**
   * Retiene la transaccion de la desactivacion justo antes de cerrar las
   * sesiones: la fila del usuario ya esta bloqueada y su UPDATE escrito, pero
   * nada esta confirmado.
   */
  const holdDeactivationTransaction = (): Hold => {
    const service = rc.app.get(RemoteSessionsService);
    // Igual que `save` en revocation.db-spec.ts: el metodo del prototipo,
    // porque tras el spy el de la instancia es el espia.
    type Close = {
      closeLiveSessionsWithin: (...args: unknown[]) => Promise<unknown>;
    };
    const realClose = (RemoteSessionsService.prototype as unknown as Close)
      .closeLiveSessionsWithin;
    const reached = deferred();
    const gate = deferred();
    let armed = true;

    const spy = jest
      .spyOn(service as unknown as Close, 'closeLiveSessionsWithin')
      .mockImplementation(async (...args: unknown[]) => {
        if (armed) {
          armed = false;
          reached.resolve();
          await gate.promise;
        }

        return realClose.apply(service, args) as Promise<unknown>;
      });

    restorers.push(() => spy.mockRestore());
    // Si la prueba falla con la transaccion retenida, se libera al terminar.
    restorers.push(() => gate.resolve());

    return { reached: reached.promise, release: () => gate.resolve() };
  };

  /** Bloquea filas con una transaccion propia (lock real de PostgreSQL). */
  const lockRows = async (sql: string, params: unknown[]) => {
    const runner = rc.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query(sql, params);

    const release = async () => {
      if (!runner.isReleased) {
        if (runner.isTransactionActive) await runner.commitTransaction();
        await runner.release();
      }
    };

    restorers.push(release);

    return { release };
  };

  const waitForLockWaiters = (count: number) =>
    waitFor(
      async () => (await rc.lockWaiters()) >= count,
      `${count} transaccion(es) esperando un lock`,
    );

  // ---------------------------------------------------------------------------
  // Escenarios
  // ---------------------------------------------------------------------------

  interface Scenario {
    admin: Technician;
    technician: Technician;
    tablet: EnrolledDevice;
    tabletSocket: TestSocket;
    supportRequestId: string;
  }

  interface LiveScenario extends Scenario {
    sessionId: string;
    console: TestSocket;
  }

  const connectedDevice = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectDevice(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await waitFor(
      () => socket.received('device:connected').length > 0,
      'device:connected',
    );
    return socket;
  };

  const connectedTechnician = async (token: string): Promise<TestSocket> => {
    const socket = rc.connectTechnician(token);
    expect(await socket.outcome).toEqual({ connected: true });
    await settle(50);
    return socket;
  };

  /** Tablet ONLINE con una solicitud ACCEPTED del tecnico, sin sesion. */
  const onlineTablet = async (
    technician?: Technician,
    admin?: Technician,
  ): Promise<Scenario> => {
    const resolvedAdmin =
      admin ?? (await rc.seedTechnician([ValidRoles.admin]));
    const resolvedTechnician = technician ?? (await rc.seedTechnician());
    const tablet = await rc.enrollDevice();
    const tabletSocket = await connectedDevice(tablet.token);
    const supportRequest = await rc.seedAcceptedRequest(
      tablet.device.id,
      resolvedTechnician.user.id,
    );

    return {
      admin: resolvedAdmin,
      technician: resolvedTechnician,
      tablet,
      tabletSocket,
      supportRequestId: supportRequest.id,
    };
  };

  /**
   * Sesion creada por `POST /remote-sessions`, consola unida al signaling y,
   * opcionalmente, la tablet tambien y la sesion ACTIVE.
   */
  const liveSession = async ({
    tabletJoined = false,
    active = false,
    technician,
  }: {
    tabletJoined?: boolean;
    active?: boolean;
    technician?: Technician;
  } = {}): Promise<LiveScenario> => {
    const base = await onlineTablet(technician);
    const sessionId = await rc.createSession(
      base.technician,
      base.supportRequestId,
    );

    const console = await connectedTechnician(base.technician.token);
    expect(granted(await join(console, sessionId), 'joined')).toBe(true);

    if (tabletJoined)
      expect(granted(await join(base.tabletSocket, sessionId), 'joined')).toBe(
        true,
      );

    if (active)
      await request(rc.http)
        .post(`/remote-sessions/${sessionId}/activate`)
        .set('Authorization', `Bearer ${base.technician.token}`)
        .expect(200);

    return { ...base, sessionId, console };
  };

  const join = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(REMOTE_SESSION_JOIN_EVENT, { remoteSessionId });

  const offer = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(WEBRTC_OFFER_EVENT, { remoteSessionId, sdp: SDP_OFFER });

  const answer = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(WEBRTC_ANSWER_EVENT, {
      remoteSessionId,
      sdp: SDP_ANSWER,
    });

  const ice = (socket: TestSocket, remoteSessionId: string) =>
    socket.emitWithAck(WEBRTC_ICE_CANDIDATE_EVENT, { remoteSessionId, ...ICE });

  const patchUser = (actor: Technician, userId: string, body: object) =>
    request(rc.http)
      .patch(`/auth/users/${userId}`)
      .set('Authorization', `Bearer ${actor.token}`)
      .send(body);

  // `.then` envia la peticion YA: supertest no la envia hasta que alguien la
  // espera, y varias carreras necesitan que este en vuelo antes de seguir.
  const deactivate = (actor: Technician, userId: string) =>
    patchUser(actor, userId, { isActive: false })
      .expect(200)
      .then((response) => response);

  const reactivate = (actor: Technician, userId: string) =>
    patchUser(actor, userId, { isActive: true })
      .expect(200)
      .then((response) => response);

  const userRow = (id: string) =>
    rc.dataSource.getRepository(User).findOneByOrFail({ id });

  /** Cuenta con contrasena real, para probar el login de verdad. */
  const seedWithPassword = async (roles = [ValidRoles.tecnico]) => {
    const users = rc.dataSource.getRepository(User);
    const email = `tecnico-${randomUUID()}@test.local`;
    const user = await users.save(
      users.create({
        email,
        password: hashPassword(PASSWORD),
        fullName: 'Tecnica con contrasena',
        isActive: true,
        roles,
      }),
    );

    return { user, email };
  };

  const login = (email: string) =>
    request(rc.http).post('/auth/login').send({ email, password: PASSWORD });

  const checkStatus = (token: string) =>
    request(rc.http)
      .get('/auth/check-status')
      .set('Authorization', `Bearer ${token}`);

  const isOnline = async (admin: Technician, deviceId: string) => {
    const response = await request(rc.http)
      .get(`/devices/${deviceId}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    return (response.body as { isOnline: boolean }).isOnline;
  };

  const liveSessionsOf = (technicianId: string) =>
    rc.dataSource.getRepository(RemoteSession).countBy({
      technicianId,
      status: In([...ACTIVE_REMOTE_SESSION_STATUSES]),
    });

  const expectClosedBySystem = async (
    sessionId: string,
    supportRequestId: string,
  ) => {
    const session = await rc.sessionRow(sessionId);
    expect(session.status).toBe(RemoteSessionStatus.CLOSED);
    expect(session.endedBy).toBe(RemoteSessionEndedBy.SYSTEM);
    expect(session.endedAt).toBeInstanceOf(Date);

    const supportRequest = await rc.requestRow(supportRequestId);
    expect(supportRequest.status).toBe(SupportRequestStatus.COMPLETED);
    expect(supportRequest.closedAt?.getTime()).toBe(session.endedAt?.getTime());
  };

  /**
   * La propiedad de seguridad despues de que el endpoint confirmo la
   * desactivacion.
   */
  const expectNoTechnicianAccess = async (
    scenario: LiveScenario,
    sockets: TestSocket[],
  ): Promise<void> => {
    const { technician, sessionId, tabletSocket, admin, tablet } = scenario;

    await settle();

    // Ningun socket viejo puede usar el signaling: estan todos cerrados.
    for (const socket of sockets) {
      expect(socket.client.connected).toBe(false);
      expect(granted(await join(socket, sessionId), 'joined')).toBe(false);
      expect(granted(await offer(socket, sessionId), 'delivered')).toBe(false);
    }

    expect(tabletSocket.received(WEBRTC_OFFER_EVENT)).toEqual([]);

    // Ninguna sesion viva del tecnico.
    expect(await liveSessionsOf(technician.user.id)).toBe(0);
    await expectClosedBySystem(sessionId, scenario.supportRequestId);

    // REST rechaza la identidad inactiva.
    await checkStatus(technician.token).expect(401);
    await request(rc.http)
      .get('/remote-sessions/current')
      .set('Authorization', `Bearer ${technician.token}`)
      .expect(401);

    // Un handshake nuevo (reintento de conexion) se rechaza.
    const retry = rc.connectTechnician(technician.token);
    expect(await retry.outcome).toEqual({
      connected: false,
      code: undefined,
      message: 'Unauthorized',
    });

    // No puede iniciar sesiones nuevas.
    const another = await rc.seedAcceptedRequest(
      tablet.device.id,
      technician.user.id,
    );
    await request(rc.http)
      .post('/remote-sessions')
      .set('Authorization', `Bearer ${technician.token}`)
      .send({ supportRequestId: another.id })
      .expect(401);

    // La tablet recibio el cierre (una vez) y sigue ONLINE: no se la revoco.
    expect(tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
      { remoteSessionId: sessionId, endedBy: RemoteSessionEndedBy.SYSTEM },
    ]);
    expect(tabletSocket.client.connected).toBe(true);
    expect(await isOnline(admin, tablet.device.id)).toBe(true);
  };

  // ---------------------------------------------------------------------------
  // Contrato y efectos
  // ---------------------------------------------------------------------------

  describe('PATCH /auth/users/:id', () => {
    it('sesion ACTIVE + dos pestanas: CLOSED SYSTEM, solicitud COMPLETED, avisos, sockets fuera, tablet intacta (1, 13, 14, 16, 19, 20)', async () => {
      const scenario = await liveSession({ tabletJoined: true, active: true });
      const secondTab = await connectedTechnician(scenario.technician.token);

      const response = await deactivate(
        scenario.admin,
        scenario.technician.user.id,
      );

      expect(response.body).toEqual({
        id: scenario.technician.user.id,
        email: scenario.technician.user.email,
        fullName: scenario.technician.user.fullName,
        roles: [ValidRoles.tecnico],
        isActive: false,
      });

      // Al responder, los sockets ya estan cerrados por el servidor.
      expect(await scenario.console.disconnected).toBe('io server disconnect');
      expect(await secondTab.disconnected).toBe('io server disconnect');

      // La consola recibio el cierre antes de la desconexion.
      expect(scenario.console.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
        {
          remoteSessionId: scenario.sessionId,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);

      const stored = await userRow(scenario.technician.user.id);
      expect(stored.isActive).toBe(false);
      expect(stored.tokenVersion).toBe(1);

      await expectNoTechnicianAccess(scenario, [scenario.console, secondTab]);
    });

    it('sesion CONNECTING: tambien se cierra con SYSTEM (15)', async () => {
      const scenario = await liveSession();

      await deactivate(scenario.admin, scenario.technician.user.id);

      await expectNoTechnicianAccess(scenario, [scenario.console]);
    });

    it('no toca las sesiones CLOSED historicas del tecnico (17)', async () => {
      const technician = await rc.seedTechnician();
      const earlier = await liveSession({ technician });

      await request(rc.http)
        .post(`/remote-sessions/${earlier.sessionId}/close`)
        .set('Authorization', `Bearer ${technician.token}`)
        .expect(200);
      const historic = await rc.sessionRow(earlier.sessionId);

      const current = await liveSession({ technician, tabletJoined: true });
      await deactivate(current.admin, technician.user.id);

      const after = await rc.sessionRow(earlier.sessionId);
      expect(after.endedBy).toBe(RemoteSessionEndedBy.TECHNICIAN);
      expect(after.endedAt?.getTime()).toBe(historic.endedAt?.getTime());
      await expectClosedBySystem(current.sessionId, current.supportRequestId);
    });

    it('otro tecnico y otro dispositivo no se ven afectados (28, 29)', async () => {
      const target = await liveSession({ tabletJoined: true });
      const other = await liveSession({ tabletJoined: true });

      await deactivate(target.admin, target.technician.user.id);
      await settle();

      expect(other.console.client.connected).toBe(true);
      expect(other.tabletSocket.client.connected).toBe(true);
      expect((await rc.sessionRow(other.sessionId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
      expect(other.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual(
        [],
      );
      expect(other.console.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([]);

      expect(
        granted(await offer(other.console, other.sessionId), 'delivered'),
      ).toBe(true);
      await waitFor(
        () => other.tabletSocket.received(WEBRTC_OFFER_EVENT).length === 1,
        'offer del otro tecnico',
      );
      await checkStatus(other.technician.token).expect(200);
      expect(await isOnline(other.admin, other.tablet.device.id)).toBe(true);
    });

    it('autorizacion: tecnico, usuario y autodesactivacion rechazados; 404 y 400 sin efectos (2, 3, 4, 30)', async () => {
      const admin = await rc.seedTechnician([ValidRoles.admin]);
      const technician = await rc.seedTechnician();
      const otherTechnician = await rc.seedTechnician();
      const plain = await rc.seedTechnician([ValidRoles.user]);

      await patchUser(otherTechnician, technician.user.id, {
        isActive: false,
      }).expect(403);
      await patchUser(plain, technician.user.id, { isActive: false }).expect(
        403,
      );
      await patchUser(technician, technician.user.id, {
        isActive: false,
      }).expect(403);

      const self = await patchUser(admin, admin.user.id, {
        isActive: false,
      }).expect(409);
      expect((self.body as { code?: string }).code).toBe(
        USER_SELF_DEACTIVATION,
      );

      await patchUser(admin, randomUUID(), { isActive: false }).expect(404);
      await patchUser(admin, technician.user.id, {
        isActive: false,
        roles: [ValidRoles.admin],
      }).expect(400);
      await patchUser(admin, 'no-es-un-uuid', { isActive: false }).expect(400);

      expect((await userRow(technician.user.id)).isActive).toBe(true);
      expect((await userRow(admin.user.id)).isActive).toBe(true);
      await checkStatus(technician.token).expect(200);
    });

    it('login: un tecnico desactivado no inicia sesion (6)', async () => {
      const admin = await rc.seedTechnician([ValidRoles.admin]);
      const { user, email } = await seedWithPassword();

      await login(email).expect(200);
      await deactivate(admin, user.id);
      await login(email).expect(401);
    });

    it('reactivacion: el JWT previo no revive, no se reabre nada y la asistencia nueva exige login y consentimiento nuevos (5, 26, 27)', async () => {
      const { user, email } = await seedWithPassword();
      const first = await login(email).expect(200);
      const oldToken = (first.body as { token: string }).token;
      const technician: Technician = { user, token: oldToken };

      const scenario = await liveSession({
        technician,
        tabletJoined: true,
        active: true,
      });
      const closedBefore = scenario.tabletSocket.received(
        REMOTE_SESSION_CLOSED_EVENT,
      ).length;

      await deactivate(scenario.admin, user.id);
      const closedSession = await rc.sessionRow(scenario.sessionId);

      // Renovar con el token previo: imposible mientras esta inactivo...
      await checkStatus(oldToken).expect(401);

      await reactivate(scenario.admin, user.id);
      expect((await userRow(user.id)).tokenVersion).toBe(2);

      // ...y tampoco despues de reactivar: hay que volver a autenticarse.
      await checkStatus(oldToken).expect(401);
      const oldHandshake = rc.connectTechnician(oldToken);
      expect((await oldHandshake.outcome).connected).toBe(false);
      await request(rc.http)
        .get('/remote-sessions/current')
        .set('Authorization', `Bearer ${oldToken}`)
        .expect(401);

      const second = await login(email).expect(200);
      const newToken = (second.body as { token: string }).token;
      expect(newToken).not.toBe(oldToken);
      await checkStatus(newToken).expect(200);

      // La sesion anterior sigue CLOSED tal cual y no vuelve.
      const current = await request(rc.http)
        .get('/remote-sessions/current')
        .set('Authorization', `Bearer ${newToken}`)
        .expect(200);
      expect(current.body).toEqual({ remoteSession: null });
      const reread = await rc.sessionRow(scenario.sessionId);
      expect(reread.status).toBe(RemoteSessionStatus.CLOSED);
      expect(reread.endedBy).toBe(RemoteSessionEndedBy.SYSTEM);
      expect(reread.endedAt?.getTime()).toBe(closedSession.endedAt?.getTime());

      const console = await connectedTechnician(newToken);
      expect(granted(await join(console, scenario.sessionId), 'joined')).toBe(
        false,
      );

      // La reactivacion no reenvia ningun cierre a la tablet.
      expect(
        scenario.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT),
      ).toHaveLength(closedBefore + 1);

      // Asistencia nueva: solicitud nueva aceptada en la tablet y sesion nueva.
      const fresh = await rc.seedAcceptedRequest(
        scenario.tablet.device.id,
        user.id,
      );
      const freshSessionId = await rc.createSession(
        { user, token: newToken },
        fresh.id,
      );
      expect(freshSessionId).not.toBe(scenario.sessionId);
      expect(granted(await join(console, freshSessionId), 'joined')).toBe(true);
      await waitFor(
        () =>
          scenario.tabletSocket
            .received(REMOTE_SESSION_CREATED_EVENT)
            .some(
              (event) =>
                (event as { remoteSessionId: string }).remoteSessionId ===
                freshSessionId,
            ),
        'remote-session:created de la sesion nueva',
      );

      // Y la revocacion anterior no la alcanza.
      await settle(300);
      expect((await rc.sessionRow(freshSessionId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Operaciones en vuelo
  // ---------------------------------------------------------------------------

  describe('handshakes en vuelo', () => {
    it('handshake que leyo al tecnico activo antes de la desactivacion: se rechaza (7)', async () => {
      const scenario = await liveSession({ tabletJoined: true });
      const hold = holdUserRead(scenario.technician.user.id);

      const late = rc.connectTechnician(scenario.technician.token);
      await hold.reached;

      await deactivate(scenario.admin, scenario.technician.user.id);
      hold.release();

      expect(await late.outcome).toEqual({
        connected: false,
        code: undefined,
        message: 'Unauthorized',
      });
      await expectNoTechnicianAccess(scenario, [scenario.console, late]);
    });

    it('handshake que lee durante la transaccion sin confirmar: lee "activo" y la barrera lo rechaza (2)', async () => {
      const scenario = await liveSession();
      const transaction = holdDeactivationTransaction();

      const deactivation = deactivate(
        scenario.admin,
        scenario.technician.user.id,
      ).then((r) => r);
      await transaction.reached;

      // La fila esta bloqueada y su UPDATE escrito, sin confirmar: un SELECT
      // normal no espera y ve todavia `isActive = true`.
      const read = holdUserRead(scenario.technician.user.id);
      const pending = rc.connectTechnician(scenario.technician.token);
      await read.reached;

      transaction.release();
      await deactivation;
      read.release();

      expect((await pending.outcome).connected).toBe(false);
      await expectNoTechnicianAccess(scenario, [scenario.console, pending]);
    });

    it('socket que se registra tarde (ya conectado, aun fuera de su room): se cierra (8)', async () => {
      const scenario = await liveSession();
      const hold = holdTechnicianRoomJoin(scenario.technician.user.id);

      const late = rc.connectTechnician(scenario.technician.token);
      expect(await late.outcome).toEqual({ connected: true });
      await hold.reached;

      await deactivate(scenario.admin, scenario.technician.user.id);
      hold.release();

      expect(await late.disconnected).toBe('io server disconnect');
      await expectNoTechnicianAccess(scenario, [scenario.console, late]);
    });

    it('rafaga: 25 handshakes reales simultaneos con la desactivacion en medio', async () => {
      const scenario = await liveSession({ tabletJoined: true });

      const burst = Array.from({ length: 25 }, () =>
        rc.connectTechnician(scenario.technician.token),
      );
      await deactivate(scenario.admin, scenario.technician.user.id);
      await Promise.all(burst.map((socket) => socket.outcome));

      await settle(300);
      for (const socket of burst) expect(socket.client.connected).toBe(false);

      await expectNoTechnicianAccess(scenario, [scenario.console, ...burst]);
    });
  });

  describe('signaling en vuelo', () => {
    it('join que ya leyo la sesion viva: no entra (9)', async () => {
      const scenario = await liveSession({ tabletJoined: true });
      const secondTab = await connectedTechnician(scenario.technician.token);
      const hold = holdSignalingSessionRead(scenario.sessionId);

      const pendingJoin = join(secondTab, scenario.sessionId);
      await hold.reached;

      await deactivate(scenario.admin, scenario.technician.user.id);
      hold.release();

      expect(granted(await pendingJoin, 'joined')).toBe(false);
      await expectNoTechnicianAccess(scenario, [scenario.console, secondTab]);
    });

    it.each([
      ['offer', offer, WEBRTC_OFFER_EVENT],
      ['answer', answer, WEBRTC_ANSWER_EVENT],
      ['ICE', ice, WEBRTC_ICE_CANDIDATE_EVENT],
    ] as const)(
      '%s del tecnico en vuelo: no llega a la tablet (10, 11, 12)',
      async (_label, send, event) => {
        const scenario = await liveSession({ tabletJoined: true });
        const hold = holdSignalingSessionRead(scenario.sessionId);

        const pending = send(scenario.console, scenario.sessionId);
        await hold.reached;

        await deactivate(scenario.admin, scenario.technician.user.id);
        hold.release();

        expect(granted(await pending, 'delivered')).toBe(false);
        await settle();
        expect(scenario.tabletSocket.received(event)).toEqual([]);
        await expectNoTechnicianAccess(scenario, [scenario.console]);
      },
    );
  });

  describe('concurrencia sobre la misma fila', () => {
    it.each([
      ['FINALIZAR primero', 'close-first'],
      ['desactivacion primero', 'deactivation-first'],
    ] as const)(
      'FINALIZAR simultaneo (%s): una sola transicion y un solo aviso a la tablet (21)',
      async (_label, order) => {
        const scenario = await liveSession({
          tabletJoined: true,
          active: true,
        });
        const blocker = await lockRows(
          `SELECT id FROM "${rc.schema}"."remote_sessions" WHERE id = $1 FOR UPDATE`,
          [scenario.sessionId],
        );

        const close = () =>
          request(rc.http)
            .post(`/remote-sessions/${scenario.sessionId}/close`)
            .set('Authorization', `Bearer ${scenario.technician.token}`)
            .then((r) => r);
        const deactivation = () =>
          patchUser(scenario.admin, scenario.technician.user.id, {
            isActive: false,
          }).then((r) => r);

        const first = order === 'close-first' ? close() : deactivation();
        await waitForLockWaiters(1);
        const second = order === 'close-first' ? deactivation() : close();
        await waitForLockWaiters(2);

        await blocker.release();
        const [a, b] = await Promise.all([first, second]);
        const [closeResult, deactivationResult] =
          order === 'close-first' ? [a, b] : [b, a];

        expect(deactivationResult.status).toBe(200);
        // El cierre ya habia autenticado: 200 (idempotente si perdio).
        expect(closeResult.status).toBe(200);

        const session = await rc.sessionRow(scenario.sessionId);
        expect(session.status).toBe(RemoteSessionStatus.CLOSED);
        expect([
          RemoteSessionEndedBy.TECHNICIAN,
          RemoteSessionEndedBy.SYSTEM,
        ]).toContain(session.endedBy);
        const supportRequest = await rc.requestRow(scenario.supportRequestId);
        expect(supportRequest.status).toBe(SupportRequestStatus.COMPLETED);
        expect(supportRequest.closedAt?.getTime()).toBe(
          session.endedAt?.getTime(),
        );

        // Mismo endedAt en las dos respuestas.
        expect(
          new Date((closeResult.body as { endedAt: string }).endedAt).getTime(),
        ).toBe(session.endedAt?.getTime());

        await settle();
        expect(
          scenario.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT),
        ).toEqual([
          { remoteSessionId: scenario.sessionId, endedBy: session.endedBy },
        ]);
        expect(scenario.console.client.connected).toBe(false);
      },
    );

    it('cierre SYSTEM simultaneo (cierre automatico): una sola transicion (11)', async () => {
      const scenario = await liveSession({ tabletJoined: true });
      const blocker = await lockRows(
        `SELECT id FROM "${rc.schema}"."remote_sessions" WHERE id = $1 FOR UPDATE`,
        [scenario.sessionId],
      );

      const automatic = rc.app
        .get(RemoteSessionsService)
        .closeBySystem(scenario.sessionId, () => true);
      await waitForLockWaiters(1);
      const deactivation = deactivate(
        scenario.admin,
        scenario.technician.user.id,
      ).then((r) => r);
      await waitForLockWaiters(2);

      await blocker.release();
      await Promise.all([automatic, deactivation]);

      await expectClosedBySystem(scenario.sessionId, scenario.supportRequestId);
      await settle();
      expect(
        scenario.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT),
      ).toEqual([
        {
          remoteSessionId: scenario.sessionId,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);
    });

    it('dos desactivaciones administrativas simultaneas: ambas 200, una sola escritura y un solo cierre (22)', async () => {
      const scenario = await liveSession({ tabletJoined: true });
      const secondAdmin = await rc.seedTechnician([ValidRoles.admin]);
      const blocker = await lockRows(
        `SELECT id FROM "${rc.schema}"."users" WHERE id = $1 FOR UPDATE`,
        [scenario.technician.user.id],
      );

      const first = deactivate(scenario.admin, scenario.technician.user.id);
      await waitForLockWaiters(1);
      const second = deactivate(secondAdmin, scenario.technician.user.id);
      await waitForLockWaiters(2);

      await blocker.release();
      const [a, b] = await Promise.all([first, second]);
      expect((a.body as { isActive: boolean }).isActive).toBe(false);
      expect((b.body as { isActive: boolean }).isActive).toBe(false);

      expect((await userRow(scenario.technician.user.id)).tokenVersion).toBe(1);
      await expectNoTechnicianAccess(scenario, [scenario.console]);
    });
  });

  describe('POST /remote-sessions simultaneo con la desactivacion (25)', () => {
    it('si la desactivacion tiene el lock, la creacion espera y responde 401 sin dejar sesion', async () => {
      const base = await onlineTablet();
      const transaction = holdDeactivationTransaction();

      const deactivation = deactivate(base.admin, base.technician.user.id).then(
        (r) => r,
      );
      await transaction.reached;

      const created = request(rc.http)
        .post('/remote-sessions')
        .set('Authorization', `Bearer ${base.technician.token}`)
        .send({ supportRequestId: base.supportRequestId })
        .then((r) => r);
      await waitForLockWaiters(1);

      transaction.release();
      await deactivation;

      expect((await created).status).toBe(401);
      expect(
        await rc.dataSource
          .getRepository(RemoteSession)
          .countBy({ technicianId: base.technician.user.id }),
      ).toBe(0);
      expect((await rc.requestRow(base.supportRequestId)).status).toBe(
        SupportRequestStatus.ACCEPTED,
      );
      expect(base.tabletSocket.received(REMOTE_SESSION_CREATED_EVENT)).toEqual(
        [],
      );
    });

    it('si la creacion tiene el lock, la desactivacion espera y cierra la sesion nueva', async () => {
      const base = await onlineTablet();
      const service = rc.app.get(RemoteSessionsService);

      const reached = deferred();
      const gate = deferred();
      type Save = { save: (...args: unknown[]) => Promise<unknown> };
      const realSave = (RemoteSessionsService.prototype as unknown as Save)
        .save;
      const save = jest
        .spyOn(service as unknown as Save, 'save')
        .mockImplementation(async (...args: unknown[]) => {
          reached.resolve();
          await gate.promise;
          return realSave.apply(service, args) as Promise<unknown>;
        });
      restorers.push(() => save.mockRestore());
      restorers.push(() => gate.resolve());

      const created = request(rc.http)
        .post('/remote-sessions')
        .set('Authorization', `Bearer ${base.technician.token}`)
        .send({ supportRequestId: base.supportRequestId })
        .then((r) => r);
      await reached.promise;

      const deactivation = deactivate(base.admin, base.technician.user.id).then(
        (r) => r,
      );
      await waitForLockWaiters(1);

      gate.resolve();
      expect((await created).status).toBe(201);
      await deactivation;

      const sessions = await rc.dataSource
        .getRepository(RemoteSession)
        .findBy({ technicianId: base.technician.user.id });
      expect(sessions).toHaveLength(1);
      await expectClosedBySystem(sessions[0].id, base.supportRequestId);

      await waitFor(
        () =>
          base.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT).length === 1,
        'cierre de la sesion nueva en la tablet',
      );
      expect(base.tabletSocket.received(REMOTE_SESSION_CLOSED_EVENT)).toEqual([
        {
          remoteSessionId: sessions[0].id,
          endedBy: RemoteSessionEndedBy.SYSTEM,
        },
      ]);
    });
  });

  describe('fallos', () => {
    it('rollback de PostgreSQL: nada cambia, ni la cuenta, ni la barrera, ni los sockets (23)', async () => {
      const scenario = await liveSession({ tabletJoined: true });

      await rc.dataSource.query(`
        CREATE FUNCTION "${rc.schema}".rc_fail_tech() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'fallo provocado'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER rc_fail_tech BEFORE UPDATE ON "${rc.schema}"."support_requests"
          FOR EACH ROW EXECUTE FUNCTION "${rc.schema}".rc_fail_tech();
      `);
      restorers.push(async () => {
        await rc.dataSource.query(
          `DROP TRIGGER IF EXISTS rc_fail_tech ON "${rc.schema}"."support_requests";
           DROP FUNCTION IF EXISTS "${rc.schema}".rc_fail_tech();`,
        );
      });

      await patchUser(scenario.admin, scenario.technician.user.id, {
        isActive: false,
      }).expect(500);

      const stored = await userRow(scenario.technician.user.id);
      expect(stored.isActive).toBe(true);
      expect(stored.tokenVersion).toBe(0);
      expect((await rc.sessionRow(scenario.sessionId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );
      expect((await rc.requestRow(scenario.supportRequestId)).status).toBe(
        SupportRequestStatus.ACCEPTED,
      );

      await settle();
      expect(scenario.console.client.connected).toBe(true);
      expect(
        granted(await offer(scenario.console, scenario.sessionId), 'delivered'),
      ).toBe(true);
      await checkStatus(scenario.technician.token).expect(200);

      await rc.dataSource.query(
        `DROP TRIGGER rc_fail_tech ON "${rc.schema}"."support_requests"`,
      );
      await deactivate(scenario.admin, scenario.technician.user.id);
      expect(await scenario.console.disconnected).toBe('io server disconnect');
      await expectClosedBySystem(scenario.sessionId, scenario.supportRequestId);
    });

    it('error despues del commit: 500 USER_REVOCATION_INCOMPLETE, lo critico ya aplicado y repetir responde 200 (24)', async () => {
      const scenario = await liveSession({ tabletJoined: true });
      const unsubscribe = rc.app
        .get(IdentityRevocationService)
        .subscribe(() => {
          throw new Error('fallo provocado en un efecto de la revocacion');
        });
      restorers.push(unsubscribe);

      const failed = await patchUser(
        scenario.admin,
        scenario.technician.user.id,
        { isActive: false },
      ).expect(500);
      expect((failed.body as { code?: string }).code).toBe(
        USER_REVOCATION_INCOMPLETE,
      );

      // El cambio esta confirmado y el resto de efectos se aplico.
      expect((await userRow(scenario.technician.user.id)).isActive).toBe(false);
      expect(await scenario.console.disconnected).toBe('io server disconnect');

      unsubscribe();
      await deactivate(scenario.admin, scenario.technician.user.id);
      expect((await userRow(scenario.technician.user.id)).tokenVersion).toBe(1);

      await expectNoTechnicianAccess(scenario, [scenario.console]);
    });
  });
});
