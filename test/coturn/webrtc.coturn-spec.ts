import { config as loadEnv } from 'dotenv';
import { waitFor } from '../support/revocation-app';
import { AssistanceBackend, IceBody, Participant } from './support/backend';
import { ChromePeers, findChrome } from './support/chrome';
import { CoturnLab, LAB } from './support/coturn-lab';
import { TurnTransport } from './support/turn-client';

/**
 * WebRTC de verdad (Chrome) por el coturn de `infra/coturn`, con la configuracion
 * ICE que el backend da a cada extremo de una sesion.
 *
 * Tres cosas distintas, que no se confunden:
 *   - un candidato `relay` REUNIDO: coturn acepto la credencial;
 *   - el par SELECCIONADO es `relay`: los paquetes van por ahi (`getStats()`);
 *   - hay video y control, y los bytes pasan por la red de coturn.
 *
 * El otro extremo tambien es Chrome, no la tablet: la T10A ya se probo con TURN en
 * DEVICE Prompt 49 y WEB Prompt 37.
 *
 * Sin Chrome (COTURN_LAB_CHROME) se omite, y Jest lo dice.
 */

loadEnv();

interface Pair {
  local: string;
  relayProtocol: string | null;
  remote: string;
  rttMs: number;
  bytesSent: number;
  bytesReceived: number;
}

interface Report {
  candidates: Record<
    Participant,
    Array<{ type: string; relayProtocol: string | null }>
  >;
  states: Array<[Participant, string, number]>;
  iceState: string;
  channel: string;
  technician: Pair | null;
  device: Pair | null;
  video?: { framesDecoded: number; width: number; bytes: number };
}

interface Connection {
  connected: boolean;
  iceState: string;
  elapsedMs: number;
}

const chromePath = findChrome();

(chromePath ? describe : describe.skip)('WebRTC por coturn', () => {
  const lab = new CoturnLab();
  let backend: AssistanceBackend;
  let chrome: ChromePeers;

  /**
   * Configuracion nueva de los dos extremos. Para forzar un transporte se quitan
   * las demas URLs y se pone `relay`: en una sola maquina la ruta directa gana
   * siempre. Lo demas, credenciales incluidas, es lo que emitio el backend.
   */
  const configurations = async (
    only?: TurnTransport,
  ): Promise<Record<Participant, IceBody>> => {
    const prepare = async (participant: Participant): Promise<IceBody> => {
      const body = await backend.iceConfig(participant);
      const turn = body.iceServers.find((server) => server.username)!;
      backend.issued.push({
        username: turn.username!,
        credential: turn.credential!,
      });
      if (!only) return body;

      const pattern = {
        udp: /^turn:.*=udp$/,
        tcp: /^turn:.*=tcp$/,
        tls: /^turns:/,
      }[only];

      return {
        ...body,
        iceTransportPolicy: 'relay',
        iceServers: [
          { ...turn, urls: turn.urls.filter((url) => pattern.test(url)) },
        ],
      };
    };

    return {
      technician: await prepare('technician'),
      device: await prepare('device'),
    };
  };

  const connect = (
    id: string,
    options: Record<Participant, IceBody> & Record<string, unknown>,
    page = chrome,
  ) => page.call<Connection>('connect', id, options);

  const report = (id: string) => chrome.call<Report>('report', id);

  const framesGrow = async (id: string): Promise<void> => {
    const before = (await report(id)).video?.framesDecoded ?? 0;
    await waitFor(
      async () => ((await report(id)).video?.framesDecoded ?? 0) > before + 5,
      'el video no avanza',
      10_000,
    );
  };

  beforeAll(async () => {
    process.env.REMOTE_SESSION_CONNECTING_TTL_MS = '3600000';
    await lab.up();
    backend = await AssistanceBackend.start(lab.backendEnv());
    chrome = await ChromePeers.launch(chromePath!, {
      resolve: { [LAB.realm]: lab.address },
      // La CA del laboratorio no la conoce nadie.
      trustAnyCertificate: true,
    });
  });

  afterEach(() => chrome.call('closeAll'));

  afterAll(async () => {
    await chrome?.stop();
    await backend?.stop();
    await lab.down();
  });

  it('sin forzar nada reune host, srflx y relay por UDP, TCP y TLS, y elige la ruta directa', async () => {
    const connection = await connect('directo', {
      ...(await configurations()),
      waitGathering: true,
    });
    expect(connection.connected).toBe(true);

    const { candidates, technician } = await report('directo');
    for (const participant of ['technician', 'device'] as const) {
      const kinds = candidates[participant].map(({ type, relayProtocol }) =>
        relayProtocol ? `${type}/${relayProtocol}` : type,
      );
      expect(new Set(kinds)).toEqual(
        new Set(['host', 'srflx', 'relay/udp', 'relay/tcp', 'relay/tls']),
      );
    }
    // Tener un candidato relay no es usar el relay.
    // `host` o `srflx` segun el NAT que haya hasta el laboratorio: directa igual.
    expect(technician!.relayProtocol).toBeNull();
    expect(technician!.local).not.toBe('relay');
    expect(technician!.remote).not.toBe('relay');
  });

  it.each(['udp', 'tcp', 'tls'] as const)(
    'D-H: solo por el relay (%s): par seleccionado, video, control y bytes por coturn, y al cerrar no queda nada',
    async (transport) => {
      await waitFor(
        async () => (await lab.allocations()) === 0,
        'quedan asignaciones de la prueba anterior',
      );
      const { connected } = await connect(
        transport,
        await configurations(transport),
      );
      expect(connected).toBe(true);

      const network = await lab.networkBytes();
      const before = await report(transport);
      for (const pair of [before.technician, before.device])
        expect(pair).toMatchObject({
          local: 'relay',
          relayProtocol: transport,
          remote: 'relay',
        });
      expect(before.technician!.rttMs).toBeLessThan(1_000);

      await framesGrow(transport);
      expect(await chrome.call('command', transport, 'home')).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      const after = await report(transport);
      const seen = await lab.networkBytes();
      const media =
        after.technician!.bytesReceived - before.technician!.bytesReceived;
      expect(media).toBeGreaterThan(50_000);
      // Entran en el relay desde la tablet y salen hacia el tecnico.
      expect(seen.received - network.received).toBeGreaterThan(media);
      expect(seen.sent - network.sent).toBeGreaterThan(media);

      await chrome.call('close', transport);
      await waitFor(
        async () => (await lab.allocations()) === 0,
        'cerrar la conexion no libero las asignaciones',
      );
    },
  );

  it('K: dos redes sin camino directo, con la respuesta del backend intacta: un candidato privado recibe 403 y no estorba', async () => {
    const connection = await connect('dos-redes', {
      ...(await configurations()),
      dropDirect: true,
      // La propia direccion del laboratorio: privada, y nada sale de la maquina.
      extraCandidate: lab.address,
      aloneMs: 300,
    });
    expect(connection.connected).toBe(true);

    const { technician, states } = await report('dos-redes');
    // Con las tres URLs disponibles, gana UDP.
    expect(technician).toMatchObject({
      local: 'relay',
      relayProtocol: 'udp',
      remote: 'relay',
    });
    // Los dos clientes desmontan la conexion si ven `failed`.
    expect(states.map(([, state]) => state)).not.toContain('failed');
    // coturn no registra los rechazos de loopback (Docker en esta maquina).
    if (!lab.address.startsWith('127.'))
      expect(await lab.currentLogs()).toContain(
        `A peer IP ${lab.address} denied in the range`,
      );
  });

  it('por que el backend envia `all`: con `relay`, ese mismo 403 hace pasar la conexion por `failed`', async () => {
    const forced = await configurations();
    for (const participant of ['technician', 'device'] as const)
      forced[participant].iceTransportPolicy = 'relay';
    await connect('forzada', {
      ...forced,
      dropDirect: true,
      extraCandidate: lab.address,
      aloneMs: 300,
    });

    // Sin candidatos propios que sigan probando, el rechazo del unico par conocido
    // es el fin de la conexion para Chrome. Ver docs/COTURN_SECURITY.md.
    const { states } = await report('forzada');
    expect(states.map(([, state]) => state)).toContain('failed');
  });

  it('M: se recupera con credenciales nuevas mientras la conexion anterior sigue reservada', async () => {
    await connect('primera', await configurations('udp'));
    // El vencimiento va en segundos: para que la credencial sea otra.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const { connected } = await connect('segunda', await configurations('udp'));

    expect(connected).toBe(true);
    await framesGrow('segunda');
    expect((await report('primera')).iceState).toBe('connected');
    expect(await lab.allocations('udp')).toBe(4);
    await chrome.call('close', 'primera');
    await framesGrow('segunda');
  });

  it('reinicio de coturn en plena asistencia: la conexion muere y otra nueva se establece', async () => {
    await connect('antes', await configurations('tcp'));
    await framesGrow('antes');
    await lab.service('stop');

    // Sin relay no hay ni candidatos: ICE se queda en `new` y nunca dice `failed`.
    // Es lo que cubre el vigilante de la consola (WEB Prompt 36).
    const during = await connect('durante', {
      ...(await configurations('udp')),
      timeoutMs: 4_000,
    });
    expect(during).toMatchObject({ connected: false, iceState: 'new' });

    await waitFor(
      async () =>
        ['disconnected', 'failed'].includes((await report('antes')).iceState),
      'la conexion por un relay muerto sigue pareciendo viva',
      30_000,
    );
    expect(await chrome.call('command', 'antes', 'home')).toBeNull();

    await lab.service('start');
    await waitFor(
      async () => (await lab.state()).status === 'running',
      'coturn no arranco',
    );
    await waitFor(
      async () => {
        const id = `despues-${Date.now()}`;
        const { connected } = await connect(id, {
          ...(await configurations('udp')),
          timeoutMs: 3_000,
        });
        if (!connected) await chrome.call('close', id);
        else await framesGrow(id);
        return connected;
      },
      'no se pudo conectar tras el reinicio',
      30_000,
    );
  });

  it('una credencial que coturn no acepta no da ningun candidato relay', async () => {
    const good = await configurations('udp');
    const broken = (body: IceBody): IceBody => ({
      ...body,
      iceServers: body.iceServers.map((server) => ({
        ...server,
        credential: 'bm8tZXMtZXN0YS1jcmVkZW5jaWFs',
      })),
    });
    const { connected } = await connect('mala', {
      technician: broken(good.technician),
      device: broken(good.device),
      timeoutMs: 3_000,
    });

    expect(connected).toBe(false);
    expect((await report('mala')).candidates.technician).toEqual([]);
  });

  it('TLS con un certificado en el que Chrome no confia: no hay relay', async () => {
    const strict = await ChromePeers.launch(chromePath!, {
      resolve: { [LAB.realm]: lab.address },
      trustAnyCertificate: false,
    });
    try {
      const { connected } = await connect(
        'tls',
        { ...(await configurations('tls')), timeoutMs: 4_000 },
        strict,
      );
      expect(connected).toBe(false);
      expect(
        (await strict.call<Report>('report', 'tls')).candidates.technician,
      ).toEqual([]);
    } finally {
      await strict.stop();
    }
  });

  it('O: ninguna credencial en los registros de coturn', async () => {
    const logs = await lab.logs();
    for (const value of [
      lab.secret,
      ...backend.issued.map((auth) => auth.credential),
    ])
      expect(logs.includes(value)).toBe(false);
  });
});
