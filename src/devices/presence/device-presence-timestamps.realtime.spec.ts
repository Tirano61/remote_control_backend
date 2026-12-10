import { io, Socket as ClientSocket } from 'socket.io-client';
import {
  BOTH_DIRECTIONS,
  HalfOpenRelay,
} from '../../../test/support/half-open-relay';
import {
  HARNESS_DEVICE_ID,
  RealtimeHeartbeatHarness,
  startRealtimeHeartbeatHarness,
} from '../../../test/support/realtime-heartbeat-harness';
import {
  REMOTE_SESSION_JOIN_EVENT,
  WEBRTC_ICE_CANDIDATE_EVENT,
} from '../../signaling/signaling.events';
import {
  DEVICE_CONNECTED_EVENT,
  DEVICES_NAMESPACE,
} from '../gateway/devices.gateway';

/**
 * Cuantas escrituras de fechas de presencia pide el backend con sockets y
 * heartbeat REALES.
 *
 * Gateway, presencia, heartbeat de Engine.IO y `SocketIoAdapter` son los de
 * produccion; las escrituras se cuentan en `FakeDevicePresenceTimestamps`
 * (cada llamada es un `UPDATE` en produccion). El heartbeat va acelerado para
 * ver muchos PING en poco tiempo; la relacion entre PING y escrituras no
 * depende de su frecuencia.
 */
jest.setTimeout(30_000);

const PING_INTERVAL_MS = 150;
const PING_TIMEOUT_MS = 300;

describe('Fechas de presencia con sockets y heartbeat reales', () => {
  let harness: RealtimeHeartbeatHarness;
  let relay: HalfOpenRelay;
  const clients: ClientSocket[] = [];

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  const waitFor = async (
    condition: () => boolean,
    description: string,
    timeoutMs = 5_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;

    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Timeout: ${description}`);
      await sleep(5);
    }
  };

  /** Tablet conectada (por el relay) que cuenta los PING que recibe. */
  const connectTablet = async (): Promise<{
    client: ClientSocket;
    pings: () => number;
  }> => {
    const client = io(`${relay.url}${DEVICES_NAMESPACE}`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      auth: { token: harness.deviceToken() },
    });

    clients.push(client);

    let pings = 0;
    client.io.on('ping', () => (pings += 1));

    await new Promise<void>((resolve, reject) => {
      client.once(DEVICE_CONNECTED_EVENT, () => resolve());
      client.once('connect_error', reject);
    });

    return { client, pings: () => pings };
  };

  const writes = (column: 'lastConnectedAt' | 'lastDisconnectedAt') =>
    harness.presenceTimestamps.count(column, HARNESS_DEVICE_ID);

  beforeAll(async () => {
    harness = await startRealtimeHeartbeatHarness({
      heartbeat: {
        pingIntervalMs: PING_INTERVAL_MS,
        pingTimeoutMs: PING_TIMEOUT_MS,
      },
      lifecycle: {
        disconnectGraceMs: 60_000,
        connectingTtlMs: 60_000,
        startupRecoveryMs: 0,
      },
    });

    relay = await HalfOpenRelay.start(harness.port);
  });

  beforeEach(() => harness.presenceTimestamps.clear());

  afterEach(async () => {
    relay.restore();

    while (clients.length > 0) clients.pop()?.close();

    await waitFor(
      () => !harness.presence.isOnline(HARNESS_DEVICE_ID),
      'tablet OFFLINE tras la prueba',
    );
  });

  afterAll(async () => {
    await relay.close();
    await harness.close();
  });

  it('sin escrituras por PING ni por mensajes: una por conexion y una por desconexion', async () => {
    const tablet = await connectTablet();

    // Al menos 8 ciclos PING/PONG completos con la tablet conectada.
    await waitFor(() => tablet.pings() >= 8, '8 PING recibidos');

    // Mensajes del socket (signaling rechazado): tampoco escriben.
    for (let i = 0; i < 5; i++) {
      await tablet.client
        .timeout(2_000)
        .emitWithAck(REMOTE_SESSION_JOIN_EVENT, { remoteSessionId: 'x' });
      await tablet.client
        .timeout(2_000)
        .emitWithAck(WEBRTC_ICE_CANDIDATE_EVENT, {});
    }

    expect(writes('lastConnectedAt')).toBe(1);
    expect(writes('lastDisconnectedAt')).toBe(0);

    tablet.client.close();
    await waitFor(
      () => !harness.presence.isOnline(HARNESS_DEVICE_ID),
      'OFFLINE tras cerrar',
    );

    expect(writes('lastConnectedAt')).toBe(1);
    expect(writes('lastDisconnectedAt')).toBe(1);
  });

  it('timeout del heartbeat (corte silencioso): lastDisconnectedAt es la hora de la deteccion', async () => {
    await connectTablet();

    const cutAt = Date.now();
    relay.cut(BOTH_DIRECTIONS);

    await waitFor(
      () => !harness.presence.isOnline(HARNESS_DEVICE_ID),
      'el servidor detecta la caida',
    );

    const [disconnect] = harness.presenceTimestamps
      .of(HARNESS_DEVICE_ID)
      .filter((entry) => entry.column === 'lastDisconnectedAt');

    // Se detecta tras el timeout, no en el instante del corte: es la hora de
    // la DETECCION, a lo sumo pingInterval + pingTimeout despues.
    expect(disconnect.at.getTime()).toBeGreaterThan(cutAt);
    expect(disconnect.at.getTime() - cutAt).toBeLessThanOrEqual(
      PING_INTERVAL_MS + PING_TIMEOUT_MS + 250,
    );
    expect(writes('lastDisconnectedAt')).toBe(1);
  });

  it('dos sockets: cerrar el viejo no escribe; cerrar el ultimo, una vez', async () => {
    const old = await connectTablet();
    const current = await connectTablet();

    expect(writes('lastConnectedAt')).toBe(2);

    old.client.close();
    await sleep(200);

    expect(harness.presence.isOnline(HARNESS_DEVICE_ID)).toBe(true);
    expect(writes('lastDisconnectedAt')).toBe(0);

    current.client.close();
    await waitFor(
      () => !harness.presence.isOnline(HARNESS_DEVICE_ID),
      'OFFLINE al cerrar el ultimo',
    );

    expect(writes('lastDisconnectedAt')).toBe(1);
  });
});
