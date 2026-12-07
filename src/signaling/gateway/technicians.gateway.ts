import { Logger, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { DefaultEventsMap, Namespace, Socket } from 'socket.io';
import { AuthService } from '../../auth/auth.service';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import {
  JoinRemoteSessionAck,
  joinRejected,
  relayRejected,
  SignalingErrorCode,
  SignalingRelayAck,
} from '../interfaces/signaling-ack.interface';
import {
  SignalingIdentity,
  SignalingParticipant,
  SignalingSocketData,
} from '../interfaces/signaling-participant.interface';
import { SignalingRealtimeService } from '../realtime/signaling-realtime.service';
import {
  ALL_TECHNICIANS_ROOM,
  TechnicianRealtimeService,
  technicianRoom,
} from '../realtime/technician-realtime.service';
import {
  REMOTE_SESSION_JOIN_EVENT,
  WEBRTC_ANSWER_EVENT,
  WEBRTC_ICE_CANDIDATE_EVENT,
  WEBRTC_OFFER_EVENT,
} from '../signaling.events';
import { SignalingService } from '../signaling.service';

/** Namespace exclusivo de tecnicos. Las tablets tienen el suyo en `/devices`. */
export const TECHNICIANS_NAMESPACE = '/technicians';

/**
 * Roles que pueden abrir un socket de tecnico.
 *
 * Se comprueban contra `ValidRoles`, la fuente de verdad del proyecto: no hay
 * roles escritos como strings sueltos. Un usuario autenticado con cualquier otro
 * rol no entra en este namespace.
 *
 * Que `admin` entre no le da acceso a sesiones ajenas: la pertenencia se
 * comprueba sesion por sesion en `SignalingService`.
 */
export const TECHNICIAN_SOCKET_ROLES: readonly ValidRoles[] = [
  ValidRoles.admin,
  ValidRoles.tecnico,
];

/** Motivo unico de rechazo: no revela por que fallo la autenticacion. */
const UNAUTHORIZED_REASON = 'Unauthorized';

/**
 * Identidad del socket autenticado.
 *
 * Sale del JWT de usuario verificado contra la base de datos, nunca de lo que el
 * cliente envie en un payload: un `userId`, un `technicianId`, un `email` o unos
 * `roles` sueltos en el handshake no autentican nada.
 */
export interface TechnicianSocketContext {
  userId: string;
  roles: ValidRoles[];
  /**
   * Generacion del User JWT del handshake (`User.tokenVersion`). La
   * revalidacion de cada mensaje la exige igual que REST: un socket abierto con
   * un token anterior a un cambio de `isActive` no sigue autorizado.
   */
  tokenVersion: number;
  /**
   * Sello de `IdentityRevocationService` tomado ANTES de leer el usuario de
   * PostgreSQL. Si el tecnico se revoca despues, este socket deja de ser
   * admisible aunque su lectura dijera `isActive = true`.
   */
  admittedAt: number;
}

interface TechnicianSocketData extends SignalingSocketData {
  technician?: TechnicianSocketContext;
}

type TechnicianSocket = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  TechnicianSocketData
>;

type TechnicianNamespace = Namespace<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  TechnicianSocketData
>;

/**
 * Conexion realtime de la aplicacion del tecnico (Flutter Web).
 *
 * Aqui NO se lleva presencia de tecnicos ni se persiste nada: el gateway solo
 * autentica el socket, lo mete en su room personal y traduce eventos de
 * Socket.IO. El signaling entero lo resuelve `SignalingService`.
 *
 * Sirve para dos cosas distintas que conviene no confundir:
 *
 * - el signaling de WebRTC, sobre la room `remote-session:<id>`, a la que solo
 *   se entra con `remote-session:join`;
 * - los avisos de dominio dirigidos al tecnico (hoy `remote-session:closed`),
 *   sobre su room personal, en la que entra al conectarse;
 * - los avisos comunes a todos los tecnicos (hoy
 *   `support-request:queue-updated`), sobre la room `technicians:all`, en la
 *   que tambien entra al conectarse.
 *
 * CORS: el servidor de Socket.IO es uno solo para todos los namespaces, asi que
 * la configuracion no va en este decorador sino en el adaptador que instala
 * `main.ts` (`SocketIoAdapter`), configurable por variables de entorno.
 *
 * REVOCACION. El rol y el `isActive` se comprueban al abrir el socket y, de
 * nuevo contra PostgreSQL, en cada `remote-session:join` y cada `webrtc:*`.
 * Si esa revalidacion encuentra al usuario inactivo (o sin rol de tecnico), se
 * revoca su identidad en `IdentityRevocationService`: este gateway cierra en
 * el acto TODOS sus sockets (los de su room personal) y el cierre automatico
 * termina su sesion viva con `endedBy: SYSTEM`. Un handshake o un join en vuelo
 * que habian leido el estado anterior quedan rechazados por la barrera.
 *
 * La desactivacion administrativa (`PATCH /auth/users/:id`) revoca al
 * tecnico en el momento de confirmarse, por esta misma barrera: no espera a su
 * siguiente mensaje. La revalidacion sigue cubriendo los cambios hechos por
 * fuera del backend (SQL). Ver `docs/REALTIME.md`, "Technician deactivation".
 */
@WebSocketGateway({ namespace: TECHNICIANS_NAMESPACE })
export class TechniciansGateway
  implements
    OnGatewayInit<TechnicianNamespace>,
    OnGatewayConnection<TechnicianSocket>,
    OnGatewayDisconnect<TechnicianSocket>,
    OnModuleDestroy
{
  private readonly logger = new Logger(TechniciansGateway.name);

  private unsubscribeRevocations: (() => void) | null = null;

  constructor(
    private readonly authService: AuthService,
    private readonly signalingService: SignalingService,
    private readonly signalingRealtimeService: SignalingRealtimeService,

    private readonly technicianRealtimeService: TechnicianRealtimeService,

    private readonly identityRevocationService: IdentityRevocationService,
  ) {}

  /**
   * Igual que en `DevicesGateway`, la autenticacion va en un middleware del
   * namespace y no en `handleConnection`: la conexion se rechaza antes de
   * establecerse, el cliente recibe un `connect_error` y un socket sin identidad
   * nunca llega a existir.
   */
  afterInit(namespace: TechnicianNamespace): void {
    // A partir de aqui el signaling puede hacer llegar eventos a la room de
    // tecnicos de una sesion sin conocer este gateway.
    this.signalingRealtimeService.bindTechnicianNamespace(namespace);

    // Y por el mismo mecanismo, los modulos de dominio pueden avisar a un
    // tecnico concreto (`remote-session:closed`) sin conocer Socket.IO.
    this.technicianRealtimeService.bind(namespace);

    // Revocar a un tecnico cierra TODOS sus sockets en el mismo tick en que se
    // levanta la barrera. Todos estan en su room personal; uno que todavia no
    // entro en ella lo rechaza `handleConnection` al comprobar la barrera.
    this.unsubscribeRevocations = this.identityRevocationService.subscribe(
      (kind, id) => {
        if (kind !== RevocableIdentityKind.TECHNICIAN) return;

        namespace.in(technicianRoom(id)).disconnectSockets(true);
        this.logger.log(
          `Technician ${id} is no longer authorized: realtime connections closed`,
        );
      },
    );

    namespace.use((socket, next) => {
      // El sello va ANTES de cualquier lectura de PostgreSQL.
      const stamp = this.identityRevocationService.stamp();

      void this.authenticate(socket).then(
        (context) => {
          // Revocado mientras se autenticaba: lo leido ya no vale.
          if (!this.isAdmissible(context.userId, stamp))
            return next(new Error(UNAUTHORIZED_REASON));

          socket.data.technician = { ...context, admittedAt: stamp };
          next();
        },
        () => next(new Error(UNAUTHORIZED_REASON)),
      );
    });
  }

  onModuleDestroy(): void {
    this.unsubscribeRevocations?.();
    this.unsubscribeRevocations = null;
  }

  async handleConnection(client: TechnicianSocket): Promise<void> {
    const context = client.data.technician;

    // Sin identidad no paso por el middleware: no deberia ocurrir.
    if (!context) {
      client.disconnect(true);
      return;
    }

    // Room personal del tecnico, decidida por el servidor a partir del token
    // validado: el cliente no puede elegir la de otro usuario. Es infraestructura
    // interna y no forma parte del contrato publico; existe para que un aviso de
    // dominio le llegue aunque todavia no haya hecho `remote-session:join`.
    await client.join(technicianRoom(context.userId));

    // Room comun de los avisos dirigidos a todos los tecnicos (hoy la cola de
    // solicitudes en espera). Solo se llega aqui despues del middleware, que ya
    // rechazo cualquier rol fuera de `TECHNICIAN_SOCKET_ROLES`: ni un usuario
    // con rol `user`, ni un dispositivo, ni un socket sin token entran en ella.
    await client.join(ALL_TECHNICIANS_ROOM);

    // Si se revoco al tecnico mientras este socket entraba en sus rooms, el
    // barrido de la revocacion pudo no encontrarlo todavia en su room personal:
    // se cierra aqui. Sin `await` entre la comprobacion y el final.
    if (client.disconnected) return;

    if (!this.isAdmissible(context.userId, context.admittedAt)) {
      client.disconnect(true);
      return;
    }

    this.logger.log(`Technician connected: ${context.userId}`);
  }

  /**
   * Un socket del tecnico se fue.
   *
   * No hay presencia de tecnicos: lo unico que importa es si ese socket estaba
   * unido a una sesion remota. Si era el ultimo del tecnico en ella, empieza el
   * periodo de gracia del cierre automatico. Otra pestana que siga unida a la
   * misma sesion lo evita.
   */
  handleDisconnect(client: TechnicianSocket): void {
    const identity = this.identityOf(client);

    if (identity) this.signalingService.handleDisconnect(client, identity);
  }

  /**
   * El tecnico entra en la sesion remota que va a controlar.
   *
   * Es obligatorio antes de enviar cualquier `webrtc:*`.
   */
  @SubscribeMessage(REMOTE_SESSION_JOIN_EVENT)
  handleJoinRemoteSession(
    @ConnectedSocket() client: TechnicianSocket,
    @MessageBody() payload: unknown,
  ): Promise<JoinRemoteSessionAck> {
    const identity = this.identityOf(client);

    if (!identity)
      return Promise.resolve(joinRejected(SignalingErrorCode.UNAUTHORIZED));

    return this.signalingService.join(client, identity, payload);
  }

  @SubscribeMessage(WEBRTC_OFFER_EVENT)
  handleOffer(
    @ConnectedSocket() client: TechnicianSocket,
    @MessageBody() payload: unknown,
  ): Promise<SignalingRelayAck> {
    const identity = this.identityOf(client);

    if (!identity)
      return Promise.resolve(relayRejected(SignalingErrorCode.UNAUTHORIZED));

    return this.signalingService.relayOffer(client, identity, payload);
  }

  @SubscribeMessage(WEBRTC_ANSWER_EVENT)
  handleAnswer(
    @ConnectedSocket() client: TechnicianSocket,
    @MessageBody() payload: unknown,
  ): Promise<SignalingRelayAck> {
    const identity = this.identityOf(client);

    if (!identity)
      return Promise.resolve(relayRejected(SignalingErrorCode.UNAUTHORIZED));

    return this.signalingService.relayAnswer(client, identity, payload);
  }

  @SubscribeMessage(WEBRTC_ICE_CANDIDATE_EVENT)
  handleIceCandidate(
    @ConnectedSocket() client: TechnicianSocket,
    @MessageBody() payload: unknown,
  ): Promise<SignalingRelayAck> {
    const identity = this.identityOf(client);

    if (!identity)
      return Promise.resolve(relayRejected(SignalingErrorCode.UNAUTHORIZED));

    return this.signalingService.relayIceCandidate(client, identity, payload);
  }

  /**
   * Identidad con la que el signaling autoriza: siempre la del token validado.
   *
   * Nunca se construye con datos del payload del evento.
   */
  private identityOf(client: TechnicianSocket): SignalingIdentity | null {
    const context = client.data.technician;

    if (!context) return null;

    return {
      participant: SignalingParticipant.TECHNICIAN,
      id: context.userId,
      revalidate: () => this.revalidate(context.userId, context.tokenVersion),
      isCurrent: () =>
        !client.disconnected &&
        this.isAdmissible(context.userId, context.admittedAt),
    };
  }

  private isAdmissible(userId: string, stamp: number): boolean {
    return this.identityRevocationService.isAdmissible(
      RevocableIdentityKind.TECHNICIAN,
      userId,
      stamp,
    );
  }

  /**
   * Estado ACTUAL del tecnico en PostgreSQL, con las mismas reglas que el
   * handshake: usuario existente, `isActive`, generacion del token y rol de
   * tecnico.
   *
   * Si ya no cumple, se revoca su identidad: no basta con rechazar este
   * mensaje, porque sus otros sockets y su sesion viva dependen de la misma
   * autorizacion. Un fallo de la base de datos no es un rechazo y sale tal cual.
   */
  private async revalidate(
    userId: string,
    tokenVersion: number,
  ): Promise<boolean> {
    let user: User;

    try {
      user = await this.authService.validateJwtPayload({
        id: userId,
        tokenVersion,
      });
    } catch (error) {
      if (!(error instanceof UnauthorizedException)) throw error;

      this.revokeTechnician(userId);
      return false;
    }

    if (this.isTechnician(user)) return true;

    this.revokeTechnician(userId);
    return false;
  }

  private revokeTechnician(userId: string): void {
    this.logger.warn(
      `Technician ${userId} failed realtime revalidation (inactive or without technician role): revoking access`,
    );

    this.identityRevocationService.revoke(
      RevocableIdentityKind.TECHNICIAN,
      userId,
    );
  }

  /**
   * Valida el JWT de usuario del handshake y devuelve la identidad del socket.
   *
   * Reutiliza `AuthService.authenticateToken`, el mismo camino que la estrategia
   * HTTP: firma y vencimiento del token, usuario existente y `isActive`. Aqui
   * solo se anade lo especifico del namespace, que es el rol.
   */
  private async authenticate(
    socket: TechnicianSocket,
  ): Promise<Omit<TechnicianSocketContext, 'admittedAt'>> {
    const token = this.extractToken(socket);

    if (!token) throw new Error(UNAUTHORIZED_REASON);

    const user = await this.authService.authenticateToken(token);

    if (!this.isTechnician(user)) throw new Error(UNAUTHORIZED_REASON);

    return {
      userId: user.id,
      roles: user.roles,
      tokenVersion: user.tokenVersion,
    };
  }

  /** Los roles se leen del usuario recien consultado, no del token. */
  private isTechnician(user: User): boolean {
    return user.roles.some((role) => TECHNICIAN_SOCKET_ROLES.includes(role));
  }

  /**
   * Solo se acepta `auth.token`.
   *
   * Mismo criterio que en `/devices`: la identidad sale exclusivamente del token
   * validado.
   */
  private extractToken(socket: TechnicianSocket): string | null {
    const { token } = socket.handshake.auth as { token?: unknown };

    return typeof token === 'string' && token.length > 0 ? token : null;
  }
}
