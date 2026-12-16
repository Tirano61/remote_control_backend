import * as request from 'supertest';
import {
  RevocationApp,
  startRevocationApp,
} from '../../support/revocation-app';
import { TurnAuth } from './turn-client';

/**
 * Backend de PRODUCCION (modulos, guards y endpoints reales sobre PostgreSQL
 * local) con una asistencia viva, para pedirle las credenciales como lo hacen la
 * consola y la tablet. Ninguna credencial de estas pruebas sale de otro sitio,
 * salvo las que tienen que estar vencidas.
 */
export interface IceBody {
  iceServers: Array<{ urls: string[]; username?: string; credential?: string }>;
  iceTransportPolicy: string;
  expiresAt: string | null;
  ttlSeconds: number | null;
}

export type Participant = 'technician' | 'device';

const ICE_ENVS = [
  'ICE_STUN_URLS',
  'TURN_ENABLED',
  'ICE_TURN_URLS',
  'TURN_AUTH_SECRET',
  'TURN_CREDENTIAL_TTL_SECONDS',
];

export class AssistanceBackend {
  /** Todo lo emitido, para comprobar al final que no aparece en ningun log. */
  readonly issued: TurnAuth[] = [];

  private constructor(
    readonly rc: RevocationApp,
    readonly sessionId: string,
    private readonly tokens: Record<Participant, string>,
  ) {}

  static async start(env: Record<string, string>): Promise<AssistanceBackend> {
    const previous = ICE_ENVS.map((name) => [name, process.env[name]] as const);
    for (const name of ICE_ENVS) delete process.env[name];
    Object.assign(process.env, env);

    let rc: RevocationApp;
    try {
      // Los modulos leen estas variables al arrancar, y solo entonces.
      rc = await startRevocationApp();
    } finally {
      for (const [name, value] of previous)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }

    try {
      const technician = await rc.seedTechnician();
      const tablet = await rc.enrollDevice();
      // Crear la sesion exige que la tablet este conectada.
      const socket = rc.connectDevice(tablet.token);
      await expect(socket.outcome).resolves.toEqual({ connected: true });
      const { id } = await rc.seedAcceptedRequest(
        tablet.device.id,
        technician.user.id,
      );

      return new AssistanceBackend(rc, await rc.createSession(technician, id), {
        technician: technician.token,
        device: tablet.token,
      });
    } catch (error) {
      // Una aplicacion abierta dejaria a Jest esperando para siempre.
      await rc.close();
      throw error;
    }
  }

  request(participant: Participant, token = this.tokens[participant]) {
    const prefix = participant === 'device' ? '/device' : '';
    const call = request(this.rc.http).get(
      `${prefix}/remote-sessions/${this.sessionId}/ice-config`,
    );
    return token ? call.set('Authorization', `Bearer ${token}`) : call;
  }

  async iceConfig(participant: Participant): Promise<IceBody> {
    const response = await this.request(participant).expect(200);
    return response.body as IceBody;
  }

  /** La credencial TURN que el endpoint da AHORA a ese extremo. */
  async credential(participant: Participant): Promise<TurnAuth> {
    const { iceServers } = await this.iceConfig(participant);
    const { username, credential } = iceServers.find((s) => s.username)!;
    const auth = { username: username!, credential: credential! };
    this.issued.push(auth);
    return auth;
  }

  async closeSession(): Promise<void> {
    await request(this.rc.http)
      .post(`/remote-sessions/${this.sessionId}/close`)
      .set('Authorization', `Bearer ${this.tokens.technician}`)
      .expect(200);
  }

  stop(): Promise<void> {
    return this.rc.close();
  }
}
