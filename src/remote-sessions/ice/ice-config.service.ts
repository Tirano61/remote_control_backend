import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { TokenBucketRateLimiter } from '../../common/token-bucket-rate-limiter';
import { ICE_CONFIG } from '../../config/ice.config';
import type { IceConfig } from '../../config/ice.config';
import { DeviceCredential } from '../../devices/entities/device-credential.entity';
import { Device } from '../../devices/entities/device.entity';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import { RemoteSession } from '../entities/remote-session.entity';
import { ACTIVE_REMOTE_SESSION_STATUSES } from '../enums/remote-session-status.enum';
import {
  RemoteSessionParticipant,
  RemoteSessionsService,
} from '../remote-sessions.service';
import { IceConfigResponseDto } from './dto/ice-config-response.dto';
import {
  ICE_CONFIG_RATE_LIMIT,
  IceConfigRateLimitedException,
} from './ice-config-rate-limit';
import { issueTurnCredential, TurnParticipant } from './turn-credentials';

/** Identidad del Device JWT con la que pide la tablet (`@DeviceAuth()`). */
export interface IceConfigDevice {
  deviceId: string;
  credentialId: string;
}

/** Quien pide la configuracion. Sale siempre del token, nunca del cliente. */
interface IceConfigRequester {
  participant: TurnParticipant;
  kind: RevocableIdentityKind;
  id: string;
  /** Pertenencia de la sesion, para el WHERE. */
  owner: RemoteSessionParticipant;
  /** Bloquea la fila de la identidad y exige que SIGA autorizada. */
  lockIdentityOrFail: (manager: EntityManager) => Promise<void>;
}

/**
 * Configuracion ICE de cada participante de una sesion remota, con credenciales
 * TURN temporales cuando TURN esta habilitado.
 *
 * Es una lectura: no crea ni cambia la sesion, no toca el signaling, no emite
 * eventos y no guarda nada. Los clientes que no la piden siguen igual.
 *
 * AUTORIDAD EN EL MOMENTO DE EMITIR. `@Auth()` / `@DeviceAuth()` validaron el
 * token al empezar la peticion, pero la sesion puede cerrarse y la identidad
 * revocarse despues. Una transaccion corta bloquea con `FOR SHARE` y relee:
 *
 * 1. la fila de la identidad (`users` o `devices`): activa y con la misma
 *    generacion de token, o con la misma credencial vigente;
 * 2. la fila de la sesion, con la pertenencia en el WHERE: `CONNECTING` o
 *    `ACTIVE`.
 *
 * `FOR SHARE` choca con los locks que toman la desactivacion, el
 * re-enrolamiento y los cierres, asi que unos y otros quedan ordenados:
 *
 * - si el cierre o la revocacion confirmo antes, aqui se lee el estado nuevo y no
 *   se emite nada;
 * - si esta peticion bloqueo antes, el cierre o la revocacion esperan a que
 *   termine: la credencial se emitio ANTES de que se confirmaran.
 *
 * No choca entre peticiones: los dos extremos pueden pedirla a la vez. El orden
 * (identidad y despues sesion) es el mismo que el de las revocaciones, y la
 * solicitud no se bloquea, asi que no hay ciclo posible con ellas ni con los
 * cierres.
 *
 * Al volver de la transaccion, la barrera de revocacion se comprueba una vez
 * mas, sin ningun `await` hasta devolver la credencial.
 *
 * LO QUE NO HACE. Una credencial ya emitida sigue valiendo en coturn hasta que
 * vence, aunque la sesion se cierre: el esquema no permite revocar una suelta.
 * Solo da derecho a reservar un relay; el video y el control los siguen cortando
 * el cierre de la sesion y los clientes, como hasta ahora.
 */
@Injectable()
export class IceConfigService implements OnModuleInit {
  private readonly logger = new Logger(IceConfigService.name);

  private readonly rateLimiter = new TokenBucketRateLimiter(
    ICE_CONFIG_RATE_LIMIT,
  );

  constructor(
    @Inject(ICE_CONFIG)
    private readonly config: IceConfig,

    private readonly dataSource: DataSource,

    private readonly remoteSessionsService: RemoteSessionsService,

    private readonly identityRevocationService: IdentityRevocationService,
  ) {}

  onModuleInit(): void {
    const { stunUrls, turn } = this.config;

    this.logger.log(
      `ICE configuration: ${stunUrls.length} STUN URL(s), ` +
        (turn
          ? `${turn.urls.length} TURN URL(s) with ${turn.credentialTtlSeconds} s credentials`
          : 'TURN disabled'),
    );
  }

  /**
   * Para el tecnico de la sesion. Un `admin` no queda por encima: la sesion de
   * otro responde `404`, igual que en el resto de endpoints.
   */
  forTechnician(
    remoteSessionId: string,
    user: User,
  ): Promise<IceConfigResponseDto> {
    return this.issue(remoteSessionId, {
      participant: 'technician',
      kind: RevocableIdentityKind.TECHNICIAN,
      id: user.id,
      owner: { technicianId: user.id },
      lockIdentityOrFail: (manager) =>
        this.remoteSessionsService.lockActiveTechnicianOrFail(manager, user),
    });
  }

  /** Para el dispositivo de la sesion. */
  forDevice(
    remoteSessionId: string,
    device: IceConfigDevice,
  ): Promise<IceConfigResponseDto> {
    return this.issue(remoteSessionId, {
      participant: 'device',
      kind: RevocableIdentityKind.DEVICE,
      id: device.deviceId,
      owner: { deviceId: device.deviceId },
      lockIdentityOrFail: (manager) =>
        this.lockAuthorizedDeviceOrFail(manager, device),
    });
  }

  private async issue(
    remoteSessionId: string,
    requester: IceConfigRequester,
  ): Promise<IceConfigResponseDto> {
    const { participant, kind, id, owner, lockIdentityOrFail } = requester;

    // Antes de abrir la transaccion: una rafaga no ocupa el pool de conexiones.
    const decision = this.rateLimiter.tryConsume(`${kind}:${id}`);

    if (!decision.allowed)
      throw new IceConfigRateLimitedException(decision.retryAfterMs);

    // El sello va ANTES de leer PostgreSQL (ver `IdentityRevocationService`).
    const stamp = this.identityRevocationService.stamp();

    await this.dataSource.transaction(async (manager) => {
      await lockIdentityOrFail(manager);
      await this.lockLiveSessionOrFail(manager, remoteSessionId, owner);
    });

    // Sin `await` desde aqui.
    if (!this.identityRevocationService.isAdmissible(kind, id, stamp))
      throw new UnauthorizedException('Token not valid');

    const response = this.build(participant, remoteSessionId, new Date());

    // Ni el username ni la credencial: solo quien y para que sesion.
    this.logger.log(
      `ICE configuration issued to the ${participant} of remote session ${remoteSessionId} (TURN: ${response.expiresAt !== null})`,
    );

    return response;
  }

  /**
   * Mismas reglas y textos que `@DeviceAuth()`, releidas con la fila del
   * dispositivo bloqueada.
   *
   * La credencial va en una consulta APARTE, posterior al lock: en READ
   * COMMITTED cada sentencia toma su propia instantanea, y solo una posterior ve
   * la credencial que acaba de revocar un re-enrolamiento que no modifico la
   * fila del dispositivo. Es el mismo motivo que en `DeviceDiagnosticsService`.
   */
  private async lockAuthorizedDeviceOrFail(
    manager: EntityManager,
    { deviceId, credentialId }: IceConfigDevice,
  ): Promise<void> {
    const device = await manager.findOne(Device, {
      where: { id: deviceId },
      lock: { mode: 'pessimistic_read' },
    });

    if (!device) throw new UnauthorizedException('Token not valid');

    if (!device.isActive)
      throw new UnauthorizedException('Device is inactive, talk with an admin');

    const credentialIsCurrent = await manager.existsBy(DeviceCredential, {
      id: credentialId,
      deviceId,
      revokedAt: IsNull(),
    });

    if (!credentialIsCurrent)
      throw new UnauthorizedException('Token not valid');
  }

  /**
   * Sesion viva del participante, con su fila bloqueada con `FOR SHARE`.
   *
   * La pertenencia viaja en el WHERE, igual que en `RemoteSessionsService`: una
   * sesion ajena responde `404` como una inexistente. El estado NO: la sesion
   * propia ya cerrada responde `409`, como en `/activate`.
   */
  private async lockLiveSessionOrFail(
    manager: EntityManager,
    id: string,
    owner: RemoteSessionParticipant,
  ): Promise<void> {
    const remoteSession = await manager.findOne(RemoteSession, {
      where: { id, ...owner },
      select: { id: true, status: true },
      lock: { mode: 'pessimistic_read' },
    });

    if (!remoteSession)
      throw new NotFoundException(`Remote session with id ${id} not found`);

    if (!ACTIVE_REMOTE_SESSION_STATUSES.includes(remoteSession.status))
      throw new ConflictException(
        `Remote session with id ${id} is already closed`,
      );
  }

  private build(
    participant: TurnParticipant,
    remoteSessionId: string,
    now: Date,
  ): IceConfigResponseDto {
    const { stunUrls, turn } = this.config;

    const response: IceConfigResponseDto = {
      iceServers: stunUrls.length > 0 ? [{ urls: [...stunUrls] }] : [],
      iceTransportPolicy: 'all',
      expiresAt: null,
      ttlSeconds: null,
    };

    if (!turn) return response;

    const { username, credential, expiresAt } = issueTurnCredential(
      turn.authSecret,
      participant,
      remoteSessionId,
      turn.credentialTtlSeconds,
      now,
    );

    response.iceServers.push({ urls: [...turn.urls], username, credential });
    response.expiresAt = expiresAt;
    response.ttlSeconds = turn.credentialTtlSeconds;

    return response;
  }
}
