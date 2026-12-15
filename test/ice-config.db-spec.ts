import { config as loadEnv } from 'dotenv';
import { createHmac, randomInt, randomUUID } from 'crypto';
import * as request from 'supertest';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { Device } from '../src/devices/entities/device.entity';
import {
  ICE_CONFIG_RATE_LIMIT,
  ICE_CONFIG_RATE_LIMITED,
} from '../src/remote-sessions/ice/ice-config-rate-limit';
import { RemoteSessionStatus } from '../src/remote-sessions/enums/remote-session-status.enum';
import { parkTransactions } from './support/park-transaction';
import {
  RevocationApp,
  settle,
  startRevocationApp,
  Technician,
  TestSocket,
  waitFor,
} from './support/revocation-app';

/**
 * `ice-config` contra PostgreSQL REAL, con los modulos de produccion, la
 * autenticacion real de las dos identidades y los flujos REST completos.
 *
 * Las carreras con el cierre y con las revocaciones son deterministas: la
 * transaccion REAL se detiene a mitad de camino con un trigger (ver
 * `parkTransactions`), o la propia peticion se detiene en un lock que sostiene
 * la prueba.
 *
 * NO forma parte de `npm test`: `npm run test:db` con un PostgreSQL local.
 */

loadEnv();

const TURN_SECRET = 'db-spec-turn-secret-0123456789-abcdef';
const TTL = 900;
const ICE_ENV: Record<string, string> = {
  ICE_STUN_URLS: 'stun:turn.example.net:3478',
  TURN_ENABLED: 'true',
  ICE_TURN_URLS:
    'turn:turn.example.net:3478?transport=udp,turn:turn.example.net:3478?transport=tcp',
  TURN_AUTH_SECRET: TURN_SECRET,
  TURN_CREDENTIAL_TTL_SECONDS: String(TTL),
};

interface IceBody {
  iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  iceTransportPolicy: string;
  expiresAt: string | null;
  ttlSeconds: number | null;
}

interface Enrolled {
  device: Device;
  secret: string;
  token: string;
}

interface Assistance {
  sessionId: string;
  technician: Technician;
  tablet: Enrolled;
  technicianSocket: TestSocket;
  tabletSocket: TestSocket;
}

describe('Configuracion ICE por sesion (PostgreSQL real)', () => {
  let rc: RevocationApp;
  let admin: Technician;
  const queries: Array<{ query: string; parameters: unknown[] }> = [];
  const previousEnv: Record<string, string | undefined> = {};

  const call = (
    method: 'get' | 'post' | 'patch',
    path: string,
    token: string,
  ) => request(rc.http)[method](path).set('Authorization', `Bearer ${token}`);

  /** Envia la peticion YA (supertest es perezoso hasta el primer `then`). */
  const technicianIce = (sessionId: string, token: string) =>
    call('get', `/remote-sessions/${sessionId}/ice-config`, token).then(
      (response) => response,
    );

  const deviceIce = (sessionId: string, token: string) =>
    call('get', `/device/remote-sessions/${sessionId}/ice-config`, token).then(
      (response) => response,
    );

  const setUserActive = (id: string, isActive: boolean) =>
    call('patch', `/auth/users/${id}`, admin.token)
      .send({ isActive })
      .then((response) => response);

  const setDeviceActive = (id: string, isActive: boolean) =>
    call('patch', `/devices/${id}`, admin.token)
      .send({ isActive })
      .then((response) => response);

  /** Alta, codigo de enrolamiento, activacion y login: el flujo real. */
  const enrollForReal = async (): Promise<Enrolled> => {
    const created = await call('post', '/devices', admin.token)
      .send({ name: `Tablet ${randomInt(0, 1_000_000)}` })
      .expect(201);
    const device = created.body as Device;
    const secret = await rc.reEnroll(admin, device);

    return { device, secret, token: await rc.loginDevice(device.id, secret) };
  };

  /** Presencia, solicitud, asignacion, aceptacion y sesion, todo por la API. */
  const startAssistance = async (
    technician?: Technician,
  ): Promise<Assistance> => {
    const by = technician ?? (await rc.seedTechnician());
    const tablet = await enrollForReal();

    const tabletSocket = rc.connectDevice(tablet.token);
    const technicianSocket = rc.connectTechnician(by.token);
    await expect(tabletSocket.outcome).resolves.toEqual({ connected: true });
    await expect(technicianSocket.outcome).resolves.toEqual({
      connected: true,
    });

    const created = await call(
      'post',
      '/support-requests',
      tablet.token,
    ).expect(201);
    const requestId = (created.body as { id: string }).id;
    await call(
      'post',
      `/support-requests/${requestId}/assign`,
      by.token,
    ).expect(200);
    await call(
      'post',
      `/support-requests/${requestId}/accept`,
      tablet.token,
    ).expect(200);

    return {
      sessionId: await rc.createSession(by, requestId),
      technician: by,
      tablet,
      technicianSocket,
      tabletSocket,
    };
  };

  const turnOf = (body: unknown) =>
    (body as IceBody).iceServers.find(({ username }) => username)!;

  const expectCredential = (
    body: unknown,
    participant: 'technician' | 'device',
    sessionId: string,
  ) => {
    const { iceServers, iceTransportPolicy, expiresAt, ttlSeconds } =
      body as IceBody;
    const { username, credential } = turnOf(body);
    const [expiry, subject] = username!.split(':');

    expect(iceServers).toHaveLength(2);
    expect(iceTransportPolicy).toBe('all');
    expect(ttlSeconds).toBe(TTL);
    expect(subject).toBe(`${participant}-${sessionId}`);
    expect(new Date(expiresAt!).getTime()).toBe(Number(expiry) * 1_000);
    expect(credential).toBe(
      createHmac('sha1', TURN_SECRET).update(username!).digest('base64'),
    );
  };

  const waitForLockWaiters = (count: number, description: string) =>
    waitFor(async () => (await rc.lockWaiters()) >= count, description);

  beforeAll(async () => {
    // Los modulos leen estas variables al arrancar.
    for (const [name, value] of Object.entries(ICE_ENV)) {
      previousEnv[name] = process.env[name];
      process.env[name] = value;
    }

    rc = await startRevocationApp({
      onQuery: (query, parameters = []) => queries.push({ query, parameters }),
    });
    admin = await rc.seedTechnician([ValidRoles.admin]);
  });

  afterEach(() => {
    rc.closeClients();
    queries.length = 0;
  });

  afterAll(async () => {
    await rc?.close();

    for (const [name, value] of Object.entries(previousEnv))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  describe('asistencia completa', () => {
    it('CONNECTING, ACTIVE, renovacion y cierre, con los dos extremos', async () => {
      const { sessionId, technician, tablet } = await startAssistance();

      const first = await technicianIce(sessionId, technician.token);
      expect(first.status).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expectCredential(first.body, 'technician', sessionId);

      const tabletFirst = await deviceIce(sessionId, tablet.token);
      expect(tabletFirst.status).toBe(200);
      expect(tabletFirst.headers['cache-control']).toBe('no-store');
      expectCredential(tabletFirst.body, 'device', sessionId);
      expect((await rc.sessionRow(sessionId)).status).toBe(
        RemoteSessionStatus.CONNECTING,
      );

      await call(
        'post',
        `/remote-sessions/${sessionId}/activate`,
        technician.token,
      ).expect(200);

      // El vencimiento va en segundos: un segundo despues ya es otra credencial.
      await settle(1_100);
      const renewed = await technicianIce(sessionId, technician.token);
      expectCredential(renewed.body, 'technician', sessionId);
      expect(turnOf(renewed.body).username).not.toBe(
        turnOf(first.body).username,
      );
      expectCredential(
        (await deviceIce(sessionId, tablet.token)).body,
        'device',
        sessionId,
      );

      await call(
        'post',
        `/remote-sessions/${sessionId}/close`,
        technician.token,
      ).expect(200);

      for (const response of [
        await technicianIce(sessionId, technician.token),
        await deviceIce(sessionId, tablet.token),
      ]) {
        expect(response.status).toBe(409);
        expect(response.text).not.toContain('credential');
      }
    });

    it('es una lectura: ni escribe, ni guarda la credencial, ni emite eventos, ni toca el signaling', async () => {
      const assistance = await startAssistance();
      const { sessionId, technician, tablet } = assistance;
      const { technicianSocket, tabletSocket } = assistance;

      for (const socket of [technicianSocket, tabletSocket])
        await expect(
          socket.emitWithAck('remote-session:join', {
            remoteSessionId: sessionId,
          }),
        ).resolves.toEqual(expect.objectContaining({ joined: true }));
      await settle();

      const before = await rc.sessionRow(sessionId);
      const deviceBefore = await rc.deviceRow(tablet.device.id);
      const eventsBefore = [technicianSocket, tabletSocket].map(({ events }) =>
        [...events].map(([name, list]) => [name, list.length]),
      );
      queries.length = 0;

      const bodies = [
        (await technicianIce(sessionId, technician.token)).body as IceBody,
        (await deviceIce(sessionId, tablet.token)).body as IceBody,
      ];
      await settle();

      const statements = queries.map(({ query }) => query.trim());
      expect(
        statements.filter(
          (query) => !/^(SELECT|START TRANSACTION|COMMIT)\b/.test(query),
        ),
      ).toEqual([]);

      const sent = JSON.stringify(queries);
      for (const body of bodies) {
        expect(sent).not.toContain(turnOf(body).credential);
        expect(sent).not.toContain(turnOf(body).username);
      }
      expect(sent).not.toContain(TURN_SECRET);

      expect(await rc.sessionRow(sessionId)).toEqual(before);
      expect(await rc.deviceRow(tablet.device.id)).toEqual(deviceBefore);
      expect(
        [technicianSocket, tabletSocket].map(({ events }) =>
          [...events].map(([name, list]) => [name, list.length]),
        ),
      ).toEqual(eventsBefore);

      // La negociacion sigue igual, se haya pedido o no la configuracion.
      await expect(
        technicianSocket.emitWithAck('webrtc:offer', {
          remoteSessionId: sessionId,
          sdp: 'v=0',
        }),
      ).resolves.toEqual({ delivered: true, remoteSessionId: sessionId });
      await waitFor(
        () => tabletSocket.received('webrtc:offer').length === 1,
        'la offer llega a la tablet',
      );
    });
  });

  it('nadie mas la obtiene: otro tecnico, un admin, otra tablet y la identidad equivocada', async () => {
    const { sessionId, technician, tablet } = await startAssistance();
    const otherTechnician = await rc.seedTechnician();
    const otherTablet = await enrollForReal();
    const noRole = await rc.seedTechnician([ValidRoles.user]);

    const attempts = async (): Promise<number[]> => [
      (await technicianIce(sessionId, otherTechnician.token)).status,
      (await technicianIce(sessionId, admin.token)).status,
      (await deviceIce(sessionId, otherTablet.token)).status,
      (await technicianIce(randomUUID(), technician.token)).status,
      (await deviceIce(randomUUID(), tablet.token)).status,
      (await technicianIce(sessionId, noRole.token)).status,
      (await technicianIce(sessionId, tablet.token)).status,
      (await deviceIce(sessionId, technician.token)).status,
      (await technicianIce('no-uuid', technician.token)).status,
    ];
    const expected = [404, 404, 404, 404, 404, 403, 401, 401, 400];

    await expect(attempts()).resolves.toEqual(expected);

    // Cerrada, la sesion de otro sigue siendo un 404 y no un 409.
    await call(
      'post',
      `/device/remote-sessions/${sessionId}/close`,
      tablet.token,
    ).expect(200);
    await expect(attempts()).resolves.toEqual(expected);
  });

  describe('revocacion ya confirmada', () => {
    it('tecnico desactivado y reactivado: ni el token viejo ni la sesion vuelven', async () => {
      const { sessionId, technician, tablet } = await startAssistance();

      await setUserActive(technician.user.id, false);
      expect((await technicianIce(sessionId, technician.token)).status).toBe(
        401,
      );
      expect((await deviceIce(sessionId, tablet.token)).status).toBe(409);

      await setUserActive(technician.user.id, true);
      expect((await technicianIce(sessionId, technician.token)).status).toBe(
        401,
      );
    });

    it('dispositivo desactivado: 401; su tecnico, 409', async () => {
      const { sessionId, technician, tablet } = await startAssistance();

      await setDeviceActive(tablet.device.id, false);

      expect((await deviceIce(sessionId, tablet.token)).status).toBe(401);
      expect((await technicianIce(sessionId, technician.token)).status).toBe(
        409,
      );
    });

    it('re-enrolamiento: la credencial vieja 401; la nueva 409, porque la sesion se cerro', async () => {
      const { sessionId, tablet } = await startAssistance();

      const secret = await rc.reEnroll(admin, tablet.device);
      const renewed = await rc.loginDevice(tablet.device.id, secret);

      expect((await deviceIce(sessionId, tablet.token)).status).toBe(401);
      expect((await deviceIce(sessionId, renewed)).status).toBe(409);
    });
  });

  /**
   * La peticion paso el guard (leyo el estado anterior, todavia sin confirmar) y
   * espera el lock que sostiene la operacion real, detenida a mitad.
   */
  describe('la revocacion o el cierre llegaron antes: la peticion espera y no emite nada', () => {
    const race = async (
      parked: Parameters<typeof parkTransactions>,
      operation: () => Promise<{ status: number }>,
      pending: () => Array<Promise<request.Response>>,
    ) => {
      const gate = await parkTransactions(...parked);

      try {
        const running = operation();
        await waitForLockWaiters(1, 'la operacion esta detenida');

        const requests = pending();
        await waitForLockWaiters(
          1 + requests.length,
          'las peticiones esperan el lock',
        );
        await gate.release();

        expect((await running).status).toBe(200);
        const responses = await Promise.all(requests);
        for (const response of responses)
          expect(response.text).not.toContain('credential');
        return responses.map(({ status }) => status);
      } finally {
        await gate.release();
        await gate.drop();
      }
    };

    it('desactivacion del dispositivo', async () => {
      const { sessionId, tablet } = await startAssistance();

      await expect(
        race(
          [rc, 'devices', 'isActive'],
          () => setDeviceActive(tablet.device.id, false),
          () => [deviceIce(sessionId, tablet.token)],
        ),
      ).resolves.toEqual([401]);
    });

    it('re-enrolamiento', async () => {
      const { sessionId, tablet } = await startAssistance();
      const code = await call(
        'post',
        `/devices/${tablet.device.id}/enrollment`,
        admin.token,
      ).expect(201);

      await expect(
        race(
          [rc, 'device_credentials', 'revokedAt'],
          () =>
            request(rc.http)
              .post('/device-enrollment/activate')
              .send({
                publicId: tablet.device.publicId,
                code: (code.body as { enrollmentCode: string }).enrollmentCode,
              })
              .then((response) => response),
          () => [deviceIce(sessionId, tablet.token)],
        ),
      ).resolves.toEqual([401]);
    });

    it('desactivacion del tecnico', async () => {
      const { sessionId, technician } = await startAssistance();

      await expect(
        race(
          [rc, 'users', 'isActive'],
          () => setUserActive(technician.user.id, false),
          () => [technicianIce(sessionId, technician.token)],
        ),
      ).resolves.toEqual([401]);
    });

    it.each(['technician', 'device'] as const)(
      'cierre por %s, con los dos extremos esperando',
      async (closer) => {
        const { sessionId, technician, tablet } = await startAssistance();

        await expect(
          race(
            [rc, 'remote_sessions', 'status'],
            () =>
              (closer === 'technician'
                ? call(
                    'post',
                    `/remote-sessions/${sessionId}/close`,
                    technician.token,
                  )
                : call(
                    'post',
                    `/device/remote-sessions/${sessionId}/close`,
                    tablet.token,
                  )
              ).then((response) => response),
            () => [
              technicianIce(sessionId, technician.token),
              deviceIce(sessionId, tablet.token),
            ],
          ),
        ).resolves.toEqual([409, 409]);
      },
    );
  });

  describe('la peticion llego antes: se emite, y la revocacion espera a que termine', () => {
    it.each(['technician', 'device'] as const)('%s', async (participant) => {
      const { sessionId, technician, tablet } = await startAssistance();
      const ask = () =>
        participant === 'technician'
          ? technicianIce(sessionId, technician.token)
          : deviceIce(sessionId, tablet.token);

      // La prueba sostiene la SESION: la peticion ya tiene bloqueada su
      // identidad y espera aqui.
      const holder = rc.dataSource.createQueryRunner();
      await holder.connect();
      await holder.startTransaction();
      await holder.query(
        `SELECT 1 FROM "${rc.schema}"."remote_sessions" WHERE id = $1 FOR UPDATE`,
        [sessionId],
      );

      let revoked = false;

      try {
        const pending = ask();
        await waitForLockWaiters(1, 'la peticion espera la sesion');

        const revocation = (
          participant === 'technician'
            ? setUserActive(technician.user.id, false)
            : setDeviceActive(tablet.device.id, false)
        ).then((response) => {
          revoked = true;
          return response;
        });
        await waitForLockWaiters(2, 'la revocacion espera a la peticion');
        await settle();
        expect(revoked).toBe(false);

        await holder.commitTransaction();

        const response = await pending;
        expect(response.status).toBe(200);
        expectCredential(response.body, participant, sessionId);
        expect((await revocation).status).toBe(200);
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        await holder.release();
      }

      expect((await ask()).status).toBe(401);
      expect((await rc.sessionRow(sessionId)).status).toBe(
        RemoteSessionStatus.CLOSED,
      );
    });
  });

  it('dos peticiones no se esperan entre si', async () => {
    const { sessionId, technician, tablet } = await startAssistance();

    // Los mismos locks que toma una peticion, sostenidos sin terminar.
    const holder = rc.dataSource.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();

    try {
      for (const [table, id] of [
        ['users', technician.user.id],
        ['devices', tablet.device.id],
        ['remote_sessions', sessionId],
      ])
        await holder.query(
          `SELECT 1 FROM "${rc.schema}"."${table}" WHERE id = $1 FOR SHARE`,
          [id],
        );

      const answered: number[] = [];
      const record = ({ status }: request.Response) => answered.push(status);
      void technicianIce(sessionId, technician.token).then(record);
      void deviceIce(sessionId, tablet.token).then(record);

      // Con limite: si una de ellas esperase, `finally` la suelta.
      await waitFor(() => answered.length === 2, 'las dos responden');
      expect(answered).toEqual([200, 200]);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
  });

  it('rafaga: 429 con codigo, la sesion intacta y el otro extremo sin afectar', async () => {
    const { sessionId, technician, tablet } = await startAssistance();
    const { capacity } = ICE_CONFIG_RATE_LIMIT;

    const responses = await Promise.all(
      Array.from({ length: capacity + 5 }, () =>
        technicianIce(sessionId, technician.token),
      ),
    );
    const limited = responses.filter(({ status }) => status === 429);

    expect(responses.filter(({ status }) => status === 200)).toHaveLength(
      responses.length - limited.length,
    );
    // Una ficha puede haberse repuesto durante la rafaga.
    expect(limited.length).toBeGreaterThanOrEqual(3);
    expect(limited[0].body).toEqual(
      expect.objectContaining({
        statusCode: 429,
        code: ICE_CONFIG_RATE_LIMITED,
      }),
    );

    expect((await deviceIce(sessionId, tablet.token)).status).toBe(200);
    expect((await rc.sessionRow(sessionId)).status).toBe(
      RemoteSessionStatus.CONNECTING,
    );
  });
});
