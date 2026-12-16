import { config as loadEnv } from 'dotenv';
import { randomBytes } from 'crypto';
import { connect as connectTls, ConnectionOptions } from 'tls';
import { issueTurnCredential } from '../../src/remote-sessions/ice/turn-credentials';
import { settle, waitFor } from '../support/revocation-app';
import { AssistanceBackend } from './support/backend';
import { CoturnLab, LAB } from './support/coturn-lab';
import {
  ATTRIBUTE,
  METHOD,
  TurnAddress,
  TurnAuth,
  TurnClient,
  TurnTimeoutError,
  TurnTransport,
} from './support/turn-client';

/**
 * La configuracion de produccion de coturn (`infra/coturn`) en ejecucion, con
 * credenciales emitidas por el backend real.
 *
 * Lo que demuestra y lo que no, en docs/COTURN_DEPLOYMENT.md: todo corre en una
 * maquina, asi que no dice nada de redes de Internet distintas, NAT reales ni
 * firewalls.
 *
 * NO forma parte de `npm test`: `npm run test:coturn` con Docker y un PostgreSQL
 * local. Ver infra/coturn/README.md.
 */

loadEnv();

const TRANSPORTS: TurnTransport[] = ['udp', 'tcp', 'tls'];

describe('coturn con la configuracion de produccion', () => {
  const lab = new CoturnLab();
  const clients: TurnClient[] = [];
  let backend: AssistanceBackend;

  const open = async (
    transport: TurnTransport,
    auth: TurnAuth | null,
  ): Promise<TurnClient> => {
    const client = await TurnClient.connect(lab.server(transport), auth);
    clients.push(client);
    return client;
  };

  /** Asignacion nueva que tiene que salir bien. */
  const allocated = async (
    transport: TurnTransport,
    auth: TurnAuth,
  ): Promise<{ client: TurnClient; relayed: TurnAddress }> => {
    const client = await open(transport, auth);
    const { error, relayed } = await client.allocate();
    expect(error).toBeNull();
    return { client, relayed: relayed! };
  };

  const allocateError = async (
    auth: TurnAuth | null,
    transport: TurnTransport = 'udp',
  ) => (await (await open(transport, auth)).allocate()).error;

  /** Un dato va al peer por el relay y vuelve. */
  const echoes = async (
    client: TurnClient,
    peer: TurnAddress = LAB.peerPublic,
  ): Promise<boolean> => {
    const payload = randomBytes(900);

    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = client.nextData(800);
      client.sendTo(peer, payload);
      if ((await answer)?.equals(payload)) return true;
    }
    return false;
  };

  /** Credencial firmada por el codigo de produccion con otro reloj. */
  const credentialExpiringIn = (
    seconds: number,
    ttlSeconds = 300,
  ): TurnAuth => {
    const auth = issueTurnCredential(
      lab.secret,
      'device',
      backend.sessionId,
      ttlSeconds,
      new Date(Date.now() - (ttlSeconds - seconds) * 1_000),
    );
    backend.issued.push(auth);
    return auth;
  };

  beforeAll(async () => {
    process.env.REMOTE_SESSION_CONNECTING_TTL_MS = '3600000';
    backend = await AssistanceBackend.start(lab.backendEnv());
  });

  afterEach(() => {
    while (clients.length > 0) clients.pop()!.abandon();
  });

  afterAll(async () => {
    await backend?.stop();
    await lab.down();
  });

  describe('configuracion de produccion', () => {
    beforeAll(() => lab.up());

    it('render-config rechaza lo que coturn aceptaria en silencio', async () => {
      expect(await lab.exec('sh', '/infra/bin/render-config.test.sh')).toMatch(
        / pruebas, 0 fallos/,
      );
    });

    it.each(TRANSPORTS)(
      'A, D, E, F: las credenciales de los dos extremos reservan un relay por %s y pasa trafico',
      async (transport) => {
        for (const participant of ['technician', 'device'] as const) {
          const client = await open(
            transport,
            await backend.credential(participant),
          );
          const allocation = await client.allocate({ lifetime: 3_600 });

          expect(allocation).toMatchObject({
            error: null,
            relayed: { address: LAB.coturn },
            // Se pidieron 3600 s: manda max-allocate-lifetime.
            lifetime: 600,
          });
          expect(allocation.relayed!.port).toBeGreaterThanOrEqual(
            LAB.relayPorts[0],
          );
          expect(allocation.relayed!.port).toBeLessThanOrEqual(
            LAB.relayPorts[1],
          );

          // Por Send indication y por canal, como hacen los clientes WebRTC.
          expect(
            await client.createPermission(LAB.peerPublic.address),
          ).toBeNull();
          expect(await echoes(client)).toBe(true);
          expect(await client.bindChannel(LAB.peerPublic)).toBeNull();
          expect(await echoes(client)).toBe(true);
          await client.close();
        }
      },
    );

    it('B: rechaza una credencial alterada en cualquiera de sus partes', async () => {
      const technician = await backend.credential('technician');
      const device = await backend.credential('device');
      const [expiry, subject] = technician.username.split(':');
      const first = technician.credential[0] === 'A' ? 'B' : 'A';

      for (const auth of [
        { ...technician, credential: first + technician.credential.slice(1) },
        { ...technician, credential: device.credential },
        // Alargar la vigencia, o cambiar de sujeto, invalida la firma.
        { ...technician, username: `${Number(expiry) + 86_400}:${subject}` },
        { ...technician, username: `${expiry}:device-${backend.sessionId}` },
        { username: subject, credential: technician.credential },
      ])
        expect(await allocateError(auth)).toBe(401);
    });

    it('C: rechaza una credencial vencida para una asignacion nueva', async () => {
      for (const transport of TRANSPORTS)
        expect(await allocateError(credentialExpiringIn(-5), transport)).toBe(
          401,
        );
    });

    it('no hay acceso anonimo', async () => {
      for (const transport of TRANSPORTS) {
        const client = await open(transport, null);
        const response = await client.send(METHOD.allocate, [
          [ATTRIBUTE.requestedTransport, Buffer.from([17, 0, 0, 0])],
        ]);

        expect(response.error).toBe(401);
        expect(response.attributes.get(ATTRIBUTE.realm)!.toString()).toBe(
          LAB.realm,
        );
      }
    });

    it('STUN responde sin credenciales, para el candidato srflx, sin decir que servidor es', async () => {
      const client = await open('udp', null);
      const response = await client.send(METHOD.binding, []);

      expect(response.error).toBeNull();
      expect(response.attributes.has(ATTRIBUTE.xorMappedAddress)).toBe(true);
      expect(response.attributes.has(ATTRIBUTE.software)).toBe(false);
    });

    it('solo retransmite UDP e IPv4', async () => {
      const auth = await backend.credential('device');

      // 442 Unsupported Transport Protocol / 440 Address Family not Supported.
      expect(
        (await (await open('tcp', auth)).allocate({ protocol: 6 })).error,
      ).toBe(442);
      expect(
        (await (await open('udp', auth)).allocate({ family: 'ipv6' })).error,
      ).toBe(440);
    });

    it('M: una asignacion abandonada no impide la siguiente del mismo participante', async () => {
      const auth = await backend.credential('device');
      // Las TCP y TLS de las pruebas anteriores se van al cerrarse su socket.
      await waitFor(
        async () => (await lab.allocations('tcp')) === 0,
        'quedan asignaciones TCP de otras pruebas',
      );
      const before = await lab.allocations('udp');

      const udp = await allocated('udp', auth);
      const tcp = await allocated('tcp', auth);
      udp.client.abandon();
      tcp.client.abandon();

      const { client } = await allocated(
        'udp',
        await backend.credential('device'),
      );
      expect(await client.createPermission(LAB.peerPublic.address)).toBeNull();
      expect(await echoes(client)).toBe(true);

      // La de TCP se libera al cerrarse el socket; la de UDP sigue reservada.
      await waitFor(
        async () => (await lab.allocations('tcp')) === 0,
        'la asignacion TCP abandonada no se libero',
      );
      expect(await lab.allocations('udp')).toBe(before + 2);
      await client.close();
    });

    it('TLS: certificado verificado, 1.2 y 1.3 si, 1.1 no', async () => {
      const handshake = (options: ConnectionOptions): Promise<string> =>
        new Promise((resolve) => {
          const { host, port } = lab.server('tls');
          const socket = connectTls({ host, port, ...options });
          socket.once('secureConnect', () => {
            resolve(socket.getProtocol() ?? 'sin protocolo');
            socket.destroy();
          });
          socket.once('error', (error: NodeJS.ErrnoException) =>
            resolve(error.code ?? error.message),
          );
        });
      const trusted = { ca: lab.ca, servername: LAB.realm };

      expect(await handshake(trusted)).toBe('TLSv1.3');
      expect(await handshake({ ...trusted, maxVersion: 'TLSv1.2' })).toBe(
        'TLSv1.2',
      );
      expect(
        await handshake({
          ...trusted,
          minVersion: 'TLSv1.1',
          maxVersion: 'TLSv1.1',
          // Sin esto es el cliente quien se niega, no el servidor.
          ciphers: 'DEFAULT@SECLEVEL=0',
        }),
      ).toMatch(/ERR_SSL|ECONNRESET/);
      // Los clientes no se creen cualquier certificado ni cualquier nombre.
      expect(await handshake({ servername: LAB.realm })).toBe(
        'SELF_SIGNED_CERT_IN_CHAIN',
      );
      expect(await handshake({ ...trusted, servername: 'otro.lab.test' })).toBe(
        'ERR_TLS_CERT_ALTNAME_INVALID',
      );
    });

    it('SIGUSR2 cambia el certificado sin cortar la asignacion que ya existe', async () => {
      const { client } = await allocated(
        'tls',
        await backend.credential('technician'),
      );
      const before = client.tls!.getPeerCertificate().fingerprint256;

      await lab.exec(
        'sh',
        '/infra/lab/make-certificate.sh',
        '/etc/coturn/tls',
        LAB.realm,
      );
      await lab.signal('USR2');
      lab.ca = await lab.exec('cat', '/etc/coturn/tls/ca.pem');

      await waitFor(async () => {
        const other = await open('tls', null).catch(() => null);
        return (
          !!other && other.tls!.getPeerCertificate().fingerprint256 !== before
        );
      }, 'coturn sigue entregando el certificado anterior');

      expect(await client.refresh()).toBeNull();
      expect(await client.createPermission(LAB.peerPublic.address)).toBeNull();
      expect(await echoes(client)).toBe(true);
    });

    it('las metricas distinguen una credencial vencida de una que no es de este secreto', async () => {
      const failures = () => lab.metric('turn_auth_credential_failures');
      const before = await failures();

      await allocateError(credentialExpiringIn(-5));
      await allocateError({
        ...(await backend.credential('device')),
        credential: 'x',
      });

      await waitFor(
        async () => (await failures()) >= before + 2,
        'los fallos de autenticacion no se contaron',
      );
      const logs = await lab.currentLogs();
      expect(logs).toMatch(/have expired/);
      expect(logs).toMatch(/does not match any auth secret/);
    });
  });

  describe('K: destinos', () => {
    const FORBIDDEN = [
      '127.0.0.1',
      '0.0.0.0',
      LAB.peerInternal.address,
      LAB.coturnInternal,
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.100.100.200',
      '169.254.169.254',
      '192.0.0.192',
      '198.18.0.1',
      '168.63.129.16',
      '224.0.0.1',
      '255.255.255.255',
    ];

    it('la politica deniega loopback, redes privadas, metadatos y reservadas', async () => {
      await lab.up({ allowedPeers: 'none' });
      const { client } = await allocated(
        'udp',
        await backend.credential('device'),
      );

      for (const address of [...FORBIDDEN, LAB.peerPublic.address]) {
        expect([address, await client.createPermission(address)]).toEqual([
          address,
          403,
        ]);
        expect([
          address,
          await client.bindChannel({ address, port: 53 }),
        ]).toEqual([address, 403]);
      }

      // Justo fuera de los rangos, para no bloquear de mas. Un permiso no envia
      // ningun paquete.
      for (const address of [
        '11.0.0.1',
        '172.32.0.1',
        '192.167.255.255',
        '100.128.0.1',
        '8.8.8.8',
      ])
        expect([address, await client.createPermission(address)]).toEqual([
          address,
          null,
        ]);

      // Sin permiso, coturn tira el dato: no hay rodeo por las Send indication.
      client.sendTo(LAB.peerInternal, Buffer.from('sin permiso'));
      expect(await client.nextData(700)).toBeNull();
    });

    it('control: sin la politica, la red interna SI seria alcanzable', async () => {
      // El relay sale por la interfaz interna: si no, el eco no sabria volver.
      await lab.up({
        relayIp: LAB.coturnInternal,
        allowedPeers: LAB.peerInternal.address,
      });
      const { client } = await allocated(
        'udp',
        await backend.credential('device'),
      );

      expect(
        await client.createPermission(LAB.peerInternal.address),
      ).toBeNull();
      expect(await echoes(client, LAB.peerInternal)).toBe(true);
    });

    it('IPv6: todo lo que no es unicast global, y las IPv4 escondidas dentro', async () => {
      // Un relay IPv6 en loopback, solo para poder preguntar: no sale ningun dato.
      await lab.up({ extraDirectives: 'relay-ip=::1' });
      const client = await open('udp', await backend.credential('device'));
      expect((await client.allocate({ family: 'ipv6' })).error).toBeNull();

      for (const address of [
        '::1',
        '::',
        '::ffff:10.77.0.20',
        '::ffff:127.0.0.1',
        '::10.77.0.20',
        '64:ff9b::a4d:14',
        '2002:a4d:14::1',
        'fe80::1',
        'fc00::1',
        'fd00:ec2::254',
        'ff02::1',
        '2001:db8::1',
        '2001::1',
        '5f00::1',
      ])
        expect([address, await client.createPermission(address)]).toEqual([
          address,
          403,
        ]);

      for (const address of [
        '2606:4700:4700::1111',
        '2a00:1450:4001:81b::200e',
      ])
        expect([address, await client.createPermission(address)]).toEqual([
          address,
          null,
        ]);
    });

    it('detras de NAT: anuncia la direccion publica, relay con relay funciona y la red interna sigue cerrada', async () => {
      const publicIp = '198.51.100.7';
      await lab.up({
        relayIp: LAB.coturnInternal,
        externalIp: publicIp,
        allowedPeers: 'none',
      });

      const technician = await allocated(
        'udp',
        await backend.credential('technician'),
      );
      const device = await allocated('tcp', await backend.credential('device'));
      expect(technician.relayed.address).toBe(publicIp);
      expect(device.relayed.address).toBe(publicIp);

      expect(await technician.client.createPermission(publicIp)).toBeNull();
      expect(await device.client.createPermission(publicIp)).toBeNull();
      const arrives = device.client.nextData();
      technician.client.sendTo(device.relayed, Buffer.from('relay a relay'));
      expect((await arrives)?.toString()).toBe('relay a relay');

      expect(
        await technician.client.createPermission(LAB.peerInternal.address),
      ).toBe(403);
    });
  });

  describe('L: credenciales durante una asistencia larga', () => {
    it('la asignacion sobrevive al vencimiento y a la renovacion del nonce; la siguiente necesita credencial nueva', async () => {
      await lab.up({ extraDirectives: 'stale-nonce=4' });

      for (const transport of ['udp', 'tcp'] as const) {
        const expiring = credentialExpiringIn(4);
        const { client } = await allocated(transport, expiring);
        const challenges: number[] = [];
        client.on('challenge', (code: number) => challenges.push(code));
        await client.createPermission(LAB.peerPublic.address);

        // Pasado el vencimiento Y la vida del nonce, que obliga a autenticarse otra
        // vez con la credencial vencida.
        await settle(10_000);
        expect(await client.refresh()).toBeNull();
        expect(challenges).toContain(438);
        expect(
          await client.createPermission(LAB.peerPublic.address),
        ).toBeNull();
        expect(await echoes(client)).toBe(true);

        expect(await allocateError(expiring, transport)).toBe(401);

        const renewed = await backend.credential('device');
        expect(await allocateError(renewed, transport)).toBeNull();

        // La renovada no sirve para la asignacion vieja: es de otro username.
        client.auth = renewed;
        expect(await client.refresh()).toBe(441);
      }
    });
  });

  describe('I, J: cuotas', () => {
    it('por participante y total, liberando al cerrar y sin estorbar al otro extremo', async () => {
      await lab.up({ userQuota: 3, totalQuota: 5 });
      const device = await backend.credential('device');
      const first = await allocated('udp', device);
      await allocated('tcp', device);
      await settle(1_100);
      // Renovar no da otra cuota: cuenta el sujeto, no el vencimiento.
      await allocated('udp', await backend.credential('device'));
      expect(await allocateError(await backend.credential('device'))).toBe(486);

      const technician = await backend.credential('technician');
      await allocated('udp', technician);
      await allocated('udp', technician);
      // Cinco en total: al tecnico le queda cuota propia, pero no hay global.
      expect(await allocateError(technician)).toBe(486);

      await first.client.close();
      await waitFor(
        async () => (await allocateError(device)) === null,
        'la cuota no se libero al cerrar la asignacion',
        10_000,
      );
    });

    it('max-bps recorta el exceso de una asignacion', async () => {
      const maxBps = 100_000;
      await lab.up({ maxBps });
      const { client } = await allocated(
        'udp',
        await backend.credential('device'),
      );
      expect(await client.bindChannel(LAB.peerPublic)).toBeNull();

      let received = 0;
      client.on('data', (data: Buffer) => (received += data.length));
      const payload = randomBytes(1_000);
      const started = Date.now();
      // Unos 500 KB/s durante 4 s: cinco veces el limite.
      while (Date.now() - started < 4_000) {
        for (let i = 0; i < 5; i++) client.sendTo(LAB.peerPublic, payload);
        await settle(10);
      }
      await settle(500);

      expect(received).toBeGreaterThan(maxBps);
      expect(received).toBeLessThan(maxBps * 4 * 1.5);
    });
  });

  describe('rotacion del secreto', () => {
    it('con los dos secretos valen las credenciales viejas y las nuevas; al retirar el viejo, solo las nuevas', async () => {
      const old = await backend.credential('device');
      const rotated = randomBytes(32).toString('base64');
      const fresh = issueTurnCredential(
        rotated,
        'device',
        backend.sessionId,
        300,
        new Date(),
      );
      backend.issued.push(fresh, { username: '', credential: rotated });

      await lab.up();
      expect(await allocateError(fresh)).toBe(401);

      await lab.up({ secret: rotated, previousSecret: lab.secret });
      expect(await allocateError(old)).toBeNull();
      expect(await allocateError(fresh)).toBeNull();

      await lab.up({ secret: rotated });
      expect(await allocateError(old)).toBe(401);
      expect(await allocateError(fresh)).toBeNull();
    });
  });

  describe('fallos de infraestructura', () => {
    beforeAll(() => lab.up());

    it('coturn detenido: los clientes no obtienen relay y el backend ni se entera', async () => {
      const auth = await backend.credential('device');
      const { client } = await allocated('udp', auth);
      const started = Date.now();
      await lab.service('stop');

      await expect(client.refresh(600, 1_500)).rejects.toThrow(
        TurnTimeoutError,
      );
      await expect(open('tcp', auth)).rejects.toThrow();
      await expect(open('tls', auth)).rejects.toThrow();

      // Sigue emitiendo: no habla con coturn, ni para comprobarlo.
      expect((await backend.iceConfig('device')).iceServers).toHaveLength(2);

      await lab.service('start');
      await waitFor(
        async () => (await allocateError(auth).catch(() => -1)) === null,
        'coturn no volvio a dar asignaciones',
        20_000,
      );
      // La de antes murio con el proceso, aunque su credencial siga vigente.
      expect(await client.refresh()).toBe(437);
      expect(Date.now() - started).toBeLessThan(60_000);
    });

    it('puerto que no contesta: tiempo agotado, no un error', async () => {
      const auth = await backend.credential('device');
      await lab.service('pause');
      try {
        const client = await open('udp', auth);
        await expect(client.allocate({ timeoutMs: 1_500 })).rejects.toThrow(
          TurnTimeoutError,
        );
      } finally {
        await lab.service('unpause');
      }
      expect(await allocateError(auth)).toBeNull();
    });

    it('drenado (SIGUSR1): lo que hay sigue, lo nuevo se rechaza y el proceso termina solo', async () => {
      const auth = await backend.credential('device');
      const { client } = await allocated('udp', auth);
      await client.createPermission(LAB.peerPublic.address);
      // El resto de asignaciones de las pruebas anteriores seguirian reservadas.
      await lab.up();
      const live = await allocated('udp', auth);
      await live.client.createPermission(LAB.peerPublic.address);

      await lab.signal('USR1');
      await waitFor(
        async () => (await allocateError(auth)) !== null,
        'coturn no entro en drenado',
        10_000,
      );
      expect(await allocateError(auth)).toBe(403);
      expect(await live.client.refresh()).toBeNull();
      expect(await echoes(live.client)).toBe(true);

      await live.client.close();
      await waitFor(
        async () => (await lab.state()).status === 'exited',
        'coturn no termino al quedarse sin asignaciones',
        20_000,
      );
      expect((await lab.state()).exitCode).toBe(0);
    });

    it('el backend firma con otro secreto: 401 para todos, y el log dice por que', async () => {
      await lab.up({ secret: randomBytes(32).toString('hex') });

      for (const participant of ['technician', 'device'] as const)
        expect(await allocateError(await backend.credential(participant))).toBe(
          401,
        );

      expect(await lab.currentLogs()).toMatch(/does not match any auth secret/);
    });
  });

  describe('backend', () => {
    it('sin autorizacion no hay credencial', async () => {
      for (const participant of ['technician', 'device'] as const) {
        const anonymous = await backend.request(participant, '');
        expect(anonymous.status).toBe(401);
        expect(anonymous.text).not.toContain('credential');
      }
      // Una identidad valida, pero de otro.
      const stranger = await backend.rc.seedTechnician();
      const response = await backend.request('technician', stranger.token);
      expect(response.status).toBe(404);
      expect(response.text).not.toContain('credential');
    });

    it('cerrada la sesion no se emite nada mas, pero la credencial ya emitida vale hasta que vence', async () => {
      await lab.up();
      const auth = await backend.credential('device');
      await backend.closeSession();

      for (const participant of ['technician', 'device'] as const)
        expect((await backend.request(participant)).status).toBe(409);

      // Limitacion conocida del esquema, no un fallo de esta configuracion.
      expect(await allocateError(auth)).toBeNull();
    });
  });

  it('O: ni el secreto ni ninguna credencial aparecen en los registros de coturn', async () => {
    const logs = await lab.logs();

    // Que no sea por estar vacios: el sujeto si esta, y a proposito.
    expect(logs).toContain(`device-${backend.sessionId}`);
    expect(logs).not.toMatch(/static-auth-secret/);
    for (const value of [
      lab.secret,
      ...backend.issued.map((auth) => auth.credential),
    ])
      expect(logs.includes(value)).toBe(false);
    // Ninguna directiva de la plantilla es desconocida para esta version.
    expect(logs).not.toMatch(
      /Bad configuration|[Uu]nknown (argument|option)|unrecognized/,
    );
  });
});

/**
 * Aparte y despues: Passport guarda sus estrategias en el proceso, asi que dos
 * aplicaciones a la vez compartirian la de la ultima.
 */
describe('backend sin TURN', () => {
  it('N: sin TURN configurado no emite credenciales y la asistencia sigue siendo posible', async () => {
    const backend = await AssistanceBackend.start({ TURN_ENABLED: 'false' });
    try {
      for (const participant of ['technician', 'device'] as const)
        expect(await backend.iceConfig(participant)).toEqual({
          iceServers: [],
          iceTransportPolicy: 'all',
          expiresAt: null,
          ttlSeconds: null,
        });
    } finally {
      await backend.stop();
    }
  });
});
