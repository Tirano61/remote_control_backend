import { createHash, createHmac, randomBytes } from 'crypto';
import { createSocket, Socket as UdpSocket } from 'dgram';
import { EventEmitter } from 'events';
import { connect as connectTcp, isIPv6, Socket as TcpSocket } from 'net';
import { connect as connectTls, ConnectionOptions, TLSSocket } from 'tls';

/**
 * Cliente TURN minimo (RFC 8656) para las pruebas contra coturn.
 *
 * Existe porque `turnutils_uclient` solo dice si una prueba de carga completa
 * salio bien: aqui hace falta ver el codigo de error de CADA peticion, mantener
 * asignaciones abiertas mientras se reinicia el servidor y usar credenciales
 * arbitrarias. No es un cliente de produccion: los de verdad son los de WebRTC.
 */

export type TurnTransport = 'udp' | 'tcp' | 'tls';

export interface TurnAddress {
  address: string;
  port: number;
}

export interface TurnAuth {
  username: string;
  credential: string;
}

export interface TurnServer {
  host: string;
  port: number;
  transport: TurnTransport;
  tls?: ConnectionOptions;
}

export interface TurnResponse {
  /** `null`: respuesta de exito. */
  error: number | null;
  attributes: Map<number, Buffer>;
  transactionId: Buffer;
}

export interface Allocation {
  error: number | null;
  relayed?: TurnAddress;
  mapped?: TurnAddress;
  lifetime?: number;
}

export class TurnTimeoutError extends Error {}

export const METHOD = {
  binding: 0x001,
  allocate: 0x003,
  refresh: 0x004,
  createPermission: 0x008,
  channelBind: 0x009,
} as const;

const SEND_INDICATION = 0x0016;
const DATA_INDICATION = 0x0017;

export const ATTRIBUTE = {
  username: 0x0006,
  messageIntegrity: 0x0008,
  errorCode: 0x0009,
  channelNumber: 0x000c,
  lifetime: 0x000d,
  xorPeerAddress: 0x0012,
  data: 0x0013,
  realm: 0x0014,
  nonce: 0x0015,
  xorRelayedAddress: 0x0016,
  requestedAddressFamily: 0x0017,
  requestedTransport: 0x0019,
  xorMappedAddress: 0x0020,
  software: 0x8022,
} as const;

const COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const UDP_PROTOCOL = 17;

const uint32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};

const ipv6Bytes = (address: string): Buffer => {
  // La forma mixta (`::ffff:10.0.0.1`) se pasa antes a grupos hexadecimales.
  const mixed = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  const text = mixed
    ? `${mixed[1]}${((Number(mixed[2]) << 8) | Number(mixed[3])).toString(16)}:${((Number(mixed[4]) << 8) | Number(mixed[5])).toString(16)}`
    : address;
  const [head, tail] = text.split('::');
  const groups = (part: string | undefined) =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : [];
  const left = groups(head);
  const right = groups(tail);
  const all = text.includes('::')
    ? [
        ...left,
        ...new Array<number>(8 - left.length - right.length).fill(0),
        ...right,
      ]
    : left;

  return Buffer.concat(all.map((group) => Buffer.from([group >> 8, group])));
};

const xorAddress = (
  { address, port }: TurnAddress,
  transactionId: Buffer,
): Buffer => {
  const v6 = isIPv6(address);
  const bytes = v6
    ? ipv6Bytes(address)
    : Buffer.from(address.split('.').map(Number));
  const mask = Buffer.concat([COOKIE, transactionId]);
  const header = Buffer.from([0, v6 ? 2 : 1, 0, 0]);
  header.writeUInt16BE(port ^ 0x2112, 2);

  return Buffer.concat([header, bytes.map((byte, i) => byte ^ mask[i])]);
};

const readXorAddress = (value: Buffer): TurnAddress => ({
  port: value.readUInt16BE(2) ^ 0x2112,
  address: [...value.subarray(4, 8)]
    .map((byte, i) => byte ^ COOKIE[i])
    .join('.'),
});

const attribute = (type: number, value: Buffer): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(value.length, 2);

  return Buffer.concat([
    header,
    value,
    Buffer.alloc((4 - (value.length % 4)) % 4),
  ]);
};

const message = (
  type: number,
  transactionId: Buffer,
  body: Buffer,
  length = body.length,
): Buffer => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(length, 2);

  return Buffer.concat([header, COOKIE, transactionId, body]);
};

export class TurnClient extends EventEmitter {
  private readonly pending = new Map<
    string,
    (response: TurnResponse) => void
  >();
  private realm: string | null = null;
  private nonce: Buffer | null = null;
  private buffered = Buffer.alloc(0);
  private nextChannel = 0x4000;
  private readonly channels = new Map<number, TurnAddress>();
  auth: TurnAuth | null;

  private constructor(
    readonly server: TurnServer,
    private readonly udp: UdpSocket | null,
    private readonly stream: TcpSocket | TLSSocket | null,
    auth: TurnAuth | null,
  ) {
    super();
    this.auth = auth;
    udp?.on('message', (data) => this.receive(data));
    udp?.on('error', () => undefined);
    stream?.on('data', (data: Buffer) => this.receiveStream(data));
    stream?.on('error', () => undefined);
    stream?.on('close', () => this.emit('closed'));
  }

  static async connect(
    server: TurnServer,
    auth: TurnAuth | null = null,
  ): Promise<TurnClient> {
    if (server.transport === 'udp') {
      const udp = createSocket('udp4');
      await new Promise<void>((resolve) => udp.bind(0, resolve));
      return new TurnClient(server, udp, null, auth);
    }

    const stream =
      server.transport === 'tcp'
        ? connectTcp(server.port, server.host)
        : connectTls({
            host: server.host,
            port: server.port,
            ...server.tls,
          });

    await new Promise<void>((resolve, reject) => {
      stream.once(
        server.transport === 'tcp' ? 'connect' : 'secureConnect',
        resolve,
      );
      stream.once('error', reject);
      stream.setTimeout(5_000, () => {
        stream.destroy();
        reject(new TurnTimeoutError('sin conexion con el servidor TURN'));
      });
    });
    stream.setTimeout(0);

    return new TurnClient(server, null, stream, auth);
  }

  get tls(): TLSSocket | null {
    return this.server.transport === 'tls' ? (this.stream as TLSSocket) : null;
  }

  /** Corta sin avisar al servidor, como una red que desaparece. */
  abandon(): void {
    try {
      this.udp?.close();
    } catch {
      // Ya cerrado.
    }
    this.stream?.destroy();
  }

  /** Libera la asignacion y cierra. */
  async close(): Promise<void> {
    await this.refresh(0).catch(() => undefined);
    this.abandon();
  }

  /** Una sola peticion, sin reintentar con el nonce nuevo. */
  async send(
    method: number,
    attributes: Array<[number, Buffer]>,
    {
      authenticated = true,
      timeoutMs = 4_000,
      transactionId = randomBytes(12),
    } = {},
  ): Promise<TurnResponse> {
    const list = [...attributes];

    if (authenticated && this.auth && this.realm && this.nonce)
      list.push(
        [ATTRIBUTE.username, Buffer.from(this.auth.username)],
        [ATTRIBUTE.realm, Buffer.from(this.realm)],
        [ATTRIBUTE.nonce, this.nonce],
      );

    let body = Buffer.concat(
      list.map(([type, value]) => attribute(type, value)),
    );

    if (authenticated && this.auth && this.realm && this.nonce) {
      const key = createHash('md5')
        .update(`${this.auth.username}:${this.realm}:${this.auth.credential}`)
        .digest();
      const signed = message(method, transactionId, body, body.length + 24);
      body = Buffer.concat([
        body,
        attribute(
          ATTRIBUTE.messageIntegrity,
          createHmac('sha1', key).update(signed).digest(),
        ),
      ]);
    }

    const data = message(method, transactionId, body);
    const id = transactionId.toString('hex');

    return new Promise<TurnResponse>((resolve, reject) => {
      let resend: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(deadline);
        clearInterval(resend);
        this.pending.delete(id);
      };
      const deadline = setTimeout(() => {
        finish();
        reject(new TurnTimeoutError(`sin respuesta en ${timeoutMs} ms`));
      }, timeoutMs);

      this.pending.set(id, (response) => {
        finish();
        resolve(response);
      });
      this.write(data);
      // Solo UDP: la misma transaccion, como pide STUN.
      if (this.udp) resend = setInterval(() => this.write(data), 500);
    });
  }

  /** Peticion autenticada: responde al reto 401 y al nonce caducado 438. */
  async request(
    method: number,
    build: (transactionId: Buffer) => Array<[number, Buffer]>,
    timeoutMs?: number,
  ): Promise<TurnResponse> {
    for (let attempt = 0; ; attempt++) {
      const transactionId = randomBytes(12);
      const challenged = this.nonce !== null;
      const response = await this.send(method, build(transactionId), {
        transactionId,
        timeoutMs,
      });
      const nonce = response.attributes.get(ATTRIBUTE.nonce);
      const realm = response.attributes.get(ATTRIBUTE.realm);

      if (nonce) this.nonce = nonce;
      if (realm) this.realm = realm.toString();

      const retry =
        (response.error === 401 && !challenged) || response.error === 438;

      if (!retry || !this.auth || attempt >= 2) return response;

      this.emit('challenge', response.error);
    }
  }

  async allocate({
    lifetime = 600,
    protocol = UDP_PROTOCOL,
    family,
    timeoutMs,
  }: {
    lifetime?: number;
    protocol?: number;
    family?: 'ipv4' | 'ipv6';
    timeoutMs?: number;
  } = {}): Promise<Allocation> {
    const response = await this.request(
      METHOD.allocate,
      () => [
        [ATTRIBUTE.requestedTransport, Buffer.from([protocol, 0, 0, 0])],
        [ATTRIBUTE.lifetime, uint32(lifetime)],
        ...(family
          ? [
              [
                ATTRIBUTE.requestedAddressFamily,
                Buffer.from([family === 'ipv6' ? 2 : 1, 0, 0, 0]),
              ] as [number, Buffer],
            ]
          : []),
      ],
      timeoutMs,
    );

    if (response.error !== null) return { error: response.error };

    return {
      error: null,
      relayed: readXorAddress(
        response.attributes.get(ATTRIBUTE.xorRelayedAddress)!,
      ),
      mapped: readXorAddress(
        response.attributes.get(ATTRIBUTE.xorMappedAddress)!,
      ),
      lifetime: response.attributes.get(ATTRIBUTE.lifetime)!.readUInt32BE(),
    };
  }

  async refresh(lifetime = 600, timeoutMs?: number): Promise<number | null> {
    const { error } = await this.request(
      METHOD.refresh,
      () => [[ATTRIBUTE.lifetime, uint32(lifetime)]],
      timeoutMs,
    );
    return error;
  }

  async createPermission(address: string): Promise<number | null> {
    const { error } = await this.request(METHOD.createPermission, (id) => [
      [ATTRIBUTE.xorPeerAddress, xorAddress({ address, port: 0 }, id)],
    ]);
    return error;
  }

  async bindChannel(peer: TurnAddress): Promise<number | null> {
    const channel = this.nextChannel++;
    const number = Buffer.alloc(4);
    number.writeUInt16BE(channel);
    const { error } = await this.request(METHOD.channelBind, (id) => [
      [ATTRIBUTE.channelNumber, number],
      [ATTRIBUTE.xorPeerAddress, xorAddress(peer, id)],
    ]);
    if (error === null) this.channels.set(channel, peer);
    return error;
  }

  /** Envia por el canal del peer si lo tiene; si no, con una Send indication. */
  sendTo(peer: TurnAddress, payload: Buffer): void {
    for (const [channel, bound] of this.channels)
      if (bound.address === peer.address && bound.port === peer.port) {
        const header = Buffer.alloc(4);
        header.writeUInt16BE(channel, 0);
        header.writeUInt16BE(payload.length, 2);
        this.write(
          Buffer.concat([
            header,
            payload,
            // En TCP/TLS, ChannelData va alineado a 4 bytes.
            Buffer.alloc(this.udp ? 0 : (4 - (payload.length % 4)) % 4),
          ]),
        );
        return;
      }

    const id = randomBytes(12);
    this.write(
      message(
        SEND_INDICATION,
        id,
        Buffer.concat([
          attribute(ATTRIBUTE.xorPeerAddress, xorAddress(peer, id)),
          attribute(ATTRIBUTE.data, payload),
        ]),
      ),
    );
  }

  /** Siguiente dato recibido por el relay, o `null` si no llega ninguno. */
  nextData(timeoutMs = 1_500): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const onData = (payload: Buffer) => {
        clearTimeout(timer);
        resolve(payload);
      };
      const timer = setTimeout(() => {
        this.off('data', onData);
        resolve(null);
      }, timeoutMs);
      this.once('data', onData);
    });
  }

  private write(data: Buffer): void {
    if (this.udp)
      this.udp.send(data, this.server.port, this.server.host, () => undefined);
    else if (this.stream?.writable) this.stream.write(data);
  }

  private receiveStream(data: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, data]);

    while (this.buffered.length >= 4) {
      const isChannel = this.buffered[0] >> 6 === 1;
      const length = this.buffered.readUInt16BE(2);
      const total = isChannel ? 4 + Math.ceil(length / 4) * 4 : 20 + length;

      if (this.buffered.length < total) return;

      this.receive(this.buffered.subarray(0, total));
      this.buffered = this.buffered.subarray(total);
    }
  }

  private receive(data: Buffer): void {
    if (data[0] >> 6 === 1) {
      const length = data.readUInt16BE(2);
      this.emit('data', Buffer.from(data.subarray(4, 4 + length)));
      return;
    }

    const type = data.readUInt16BE(0);
    const attributes = new Map<number, Buffer>();

    for (let offset = 20; offset + 4 <= data.length; ) {
      const length = data.readUInt16BE(offset + 2);
      attributes.set(
        data.readUInt16BE(offset),
        Buffer.from(data.subarray(offset + 4, offset + 4 + length)),
      );
      offset += 4 + Math.ceil(length / 4) * 4;
    }

    if (type === DATA_INDICATION) {
      this.emit('data', attributes.get(ATTRIBUTE.data) ?? Buffer.alloc(0));
      return;
    }

    const transactionId = Buffer.from(data.subarray(8, 20));
    const code = attributes.get(ATTRIBUTE.errorCode);

    this.pending.get(transactionId.toString('hex'))?.({
      error: code ? code[2] * 100 + code[3] : null,
      attributes,
      transactionId,
    });
  }
}
