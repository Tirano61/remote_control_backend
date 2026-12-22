import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { User } from '../auth/entities/user.entity';
import { Device } from '../devices/entities/device.entity';
import { DevicePresenceService } from '../devices/presence/device-presence.service';
import { DeviceRealtimeService } from '../devices/realtime/device-realtime.service';
import { RemoteSession } from '../remote-sessions/entities/remote-session.entity';
import { ACTIVE_REMOTE_SESSION_STATUSES } from '../remote-sessions/enums/remote-session-status.enum';
import { TechnicianRealtimeService } from '../signaling/realtime/technician-realtime.service';
import { QuerySupportRequestsDto } from './dto/query-support-requests.dto';
import {
  CurrentSupportRequestResponseDto,
  SupportRequestResponseDto,
  SupportRequestTechnicianDto,
} from './dto/support-request-response.dto';
import { SupportRequest } from './entities/support-request.entity';
import {
  ACTIVE_SUPPORT_REQUEST_STATUSES,
  SupportRequestStatus,
} from './enums/support-request-status.enum';

/** Aviso a la tablet de que un tecnico tomo su solicitud. */
export const SUPPORT_ASSIGNED_EVENT = 'support:assigned';

/** Payload de `support:assigned`. Sin email, sin roles y sin tokens. */
export interface SupportAssignedPayload {
  supportRequestId: string;
  technician: SupportRequestTechnicianDto;
}

/**
 * Aviso al tecnico asignado de que el dispositivo cambio su solicitud.
 *
 * Es solo un disparador: la web vuelve a leer `GET /support-requests`.
 */
export const SUPPORT_REQUEST_UPDATED_EVENT = 'support-request:updated';

/** Payload de `support-request:updated`. Sin estado: REST es la fuente de verdad. */
export interface SupportRequestUpdatedPayload {
  supportRequestId: string;
}

/**
 * Aviso a todos los tecnicos y admins conectados de que cambio la cola de
 * solicitudes en espera: aparecio una `WAITING`, o una dejo de estarlo porque
 * la tomaron o la cancelo el dispositivo.
 *
 * Tambien es solo un disparador: la web vuelve a leer `GET /support-requests`.
 */
export const SUPPORT_REQUEST_QUEUE_UPDATED_EVENT =
  'support-request:queue-updated';

/** Payload de `support-request:queue-updated`. Sin estado, igual que el anterior. */
export interface SupportRequestQueueUpdatedPayload {
  supportRequestId: string;
}

/** Forma minima del error que devuelve el driver de PostgreSQL. */
interface PostgresError {
  code?: string;
}

/** unique_violation */
const UNIQUE_VIOLATION = '23505';

/** Campos que cada transicion escribe junto con el nuevo estado. */
type SupportRequestTransition = Partial<
  Pick<
    SupportRequest,
    'status' | 'technicianId' | 'assignedAt' | 'respondedAt' | 'closedAt'
  >
>;

/** De quien son las solicitudes abiertas que cierra una eliminacion. */
export type SupportRequestOwner =
  | { deviceId: string }
  | { technicianId: string };

/**
 * Solicitud que una eliminacion administrativa dejo `CANCELLED`, con el estado
 * que tenia: decide a quien hay que avisar despues del commit.
 */
export interface CancelledSupportRequest {
  id: string;
  deviceId: string;
  technicianId: string | null;
  previousStatus: SupportRequestStatus;
}

/** Datos que necesitan los avisos: nada de relaciones. */
type NotifiedSupportRequest = Pick<
  SupportRequest,
  'id' | 'status' | 'technicianId'
>;

@Injectable()
export class SupportRequestsService {
  private readonly logger = new Logger(SupportRequestsService.name);

  constructor(
    @InjectRepository(SupportRequest)
    private readonly supportRequestRepository: Repository<SupportRequest>,

    private readonly dataSource: DataSource,

    private readonly devicePresenceService: DevicePresenceService,

    private readonly deviceRealtimeService: DeviceRealtimeService,

    private readonly technicianRealtimeService: TechnicianRealtimeService,
  ) {}

  // ---------------------------------------------------------------------------
  // Dispositivo (Device JWT)
  // ---------------------------------------------------------------------------

  /**
   * Abre una solicitud de asistencia para el dispositivo autenticado.
   *
   * El dispositivo sale del Device JWT (`@GetDevice()`): el body no lleva
   * `deviceId` y no se aceptaria aunque lo llevara.
   */
  async createForDevice(device: Device): Promise<SupportRequestResponseDto> {
    // `@DeviceAuth()` ya revalida el estado del dispositivo en cada peticion;
    // se repite aqui para que la regla quede explicita en el flujo de negocio.
    if (!device.isActive)
      throw new ForbiddenException('Device is inactive, talk with an admin');

    const supportRequest = this.supportRequestRepository.create({
      deviceId: device.id,
      status: SupportRequestStatus.WAITING,
      technicianId: null,
      assignedAt: null,
      respondedAt: null,
      closedAt: null,
    });

    let created: SupportRequest;

    try {
      created = await this.dataSource.transaction(async (manager) => {
        await this.lockEnabledDevice(manager, device.id);

        return manager
          .withRepository(this.supportRequestRepository)
          .save(supportRequest);
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;

      // La unicidad de la solicitud activa la impone el indice parcial de
      // PostgreSQL: no hay un SELECT previo que pudiera perder la carrera
      // contra otra peticion del mismo dispositivo.
      if (this.isUniqueViolation(error))
        throw new ConflictException(
          'The device already has an active support request',
        );

      this.logger.error(error);

      throw new InternalServerErrorException('Please check server logs');
    }

    // Al volver de la transaccion la fila ya esta confirmada y visible por REST.
    // El aviso queda fuera del try a proposito, para que nunca pueda acabar
    // convertido en el `500` de arriba.
    this.notifyQueueUpdated(created);

    return SupportRequestResponseDto.forDevice(created);
  }

  /** Solicitud activa del dispositivo autenticado, o `null` si no tiene. */
  async findCurrentForDevice(
    deviceId: string,
  ): Promise<CurrentSupportRequestResponseDto> {
    const supportRequest = await this.supportRequestRepository.findOne({
      where: {
        deviceId,
        status: In([...ACTIVE_SUPPORT_REQUEST_STATUSES]),
      },
      relations: { technician: true },
    });

    return {
      supportRequest: supportRequest
        ? SupportRequestResponseDto.forDevice(supportRequest)
        : null,
    };
  }

  /** `ASSIGNED -> ACCEPTED`: el usuario autoriza a ese tecnico a continuar. */
  acceptByDevice(
    id: string,
    device: Device,
  ): Promise<SupportRequestResponseDto> {
    return this.runDeviceTransition(
      id,
      device,
      [SupportRequestStatus.ASSIGNED],
      {
        status: SupportRequestStatus.ACCEPTED,
        respondedAt: new Date(),
      },
    );
  }

  /** `ASSIGNED -> REJECTED`: terminal, la solicitud queda cerrada. */
  rejectByDevice(
    id: string,
    device: Device,
  ): Promise<SupportRequestResponseDto> {
    const now = new Date();

    return this.runDeviceTransition(
      id,
      device,
      [SupportRequestStatus.ASSIGNED],
      {
        status: SupportRequestStatus.REJECTED,
        respondedAt: now,
        closedAt: now,
      },
    );
  }

  /**
   * El usuario retira su autorizacion. Terminal.
   *
   * Cancelable desde `WAITING`, `ASSIGNED` y `ACCEPTED`, pero solo mientras la
   * asistencia remota no haya empezado: una vez que existe una `RemoteSession`
   * viva la solicitud deja de poder cancelarse y el usuario tiene que cortar
   * por `POST /device/remote-sessions/:id/close`, que cierra sesion y solicitud
   * a la vez. De lo contrario podria quedar una solicitud `CANCELLED` con una
   * sesion `CONNECTING`, que es justo el estado que no debe existir.
   *
   * Toda la operacion va en una transaccion que bloquea la fila de la solicitud
   * (`FOR UPDATE`): la creacion de la sesion bloquea esa misma fila, asi que
   * cancelar y abrir sesion no pueden decidir a la vez sobre el mismo estado.
   */
  async cancelByDevice(
    id: string,
    device: Device,
  ): Promise<SupportRequestResponseDto> {
    // Estado desde el que se cancela: decide a quien avisar tras el commit.
    let previousStatus: SupportRequestStatus | undefined;

    await this.dataSource.transaction(async (manager) => {
      const supportRequest = await this.lockOwnedByDeviceOrFail(
        manager,
        id,
        device.id,
      );

      if (!ACTIVE_SUPPORT_REQUEST_STATUSES.includes(supportRequest.status))
        throw new ConflictException(
          `Support request with id ${id} cannot change from ${supportRequest.status} to ${SupportRequestStatus.CANCELLED}`,
        );

      // Solo `ACCEPTED` puede tener sesion: antes de aceptar no se crea
      // ninguna, asi que en los demas estados la consulta sobraria.
      if (
        supportRequest.status === SupportRequestStatus.ACCEPTED &&
        (await this.hasLiveRemoteSession(manager, id))
      )
        // Sin detalles internos: al usuario solo le interesa que la asistencia
        // ya empezo y por donde tiene que terminarla.
        throw new ConflictException(
          `Remote assistance for support request with id ${id} already started, close the remote session instead`,
        );

      // Leido con la fila bloqueada y antes del UPDATE.
      previousStatus = supportRequest.status;

      const cancelled = await this.applyTransition(
        manager,
        id,
        ACTIVE_SUPPORT_REQUEST_STATUSES,
        {
          status: SupportRequestStatus.CANCELLED,
          closedAt: new Date(),
        },
      );

      // Con la fila bloqueada nadie ha podido moverla desde la comprobacion de
      // arriba; queda como red de seguridad del UPDATE condicional.
      if (!cancelled)
        throw new ConflictException(
          `Support request with id ${id} cannot change from ${supportRequest.status} to ${SupportRequestStatus.CANCELLED}`,
        );
    });

    // La transaccion ya hizo commit: el aviso nunca puede adelantarse al estado.
    const cancelled = await this.findByIdOrFail(id);

    // Desde `WAITING` la solicitud no tenia duenyo y lo que cambia es la cola
    // comun; desde `ASSIGNED`/`ACCEPTED` solo le interesa al tecnico asignado.
    if (previousStatus === SupportRequestStatus.WAITING)
      this.notifyQueueUpdated(cancelled);
    else this.notifyTechnicianUpdated(cancelled);

    return SupportRequestResponseDto.forDevice(cancelled);
  }

  // ---------------------------------------------------------------------------
  // Tecnicos / admin (JWT de usuario)
  // ---------------------------------------------------------------------------

  /** Listado para la aplicacion del tecnico, las mas antiguas primero. */
  async findAll(
    query: QuerySupportRequestsDto,
  ): Promise<SupportRequestResponseDto[]> {
    const supportRequests = await this.supportRequestRepository.find({
      where: query.status ? { status: query.status } : {},
      relations: { device: true, technician: true },
      order: { createdAt: 'ASC' },
    });

    return supportRequests.map((supportRequest) =>
      this.toTechnicianResponse(supportRequest),
    );
  }

  async findOne(id: string): Promise<SupportRequestResponseDto> {
    return this.toTechnicianResponse(await this.findByIdOrFail(id));
  }

  /**
   * Un tecnico toma una solicitud en espera.
   *
   * El tecnico es el usuario autenticado: `technicianId` nunca se acepta desde
   * el cliente.
   */
  async assign(
    id: string,
    technician: User,
  ): Promise<SupportRequestResponseDto> {
    const supportRequest = await this.findByIdOrFail(id);

    if (supportRequest.status !== SupportRequestStatus.WAITING)
      throw new ConflictException(
        `Support request with id ${id} is not waiting to be assigned`,
      );

    // Una tablet desconectada no puede recibir el aviso ni responder, asi que
    // no se le asigna tecnico. La solicitud sigue WAITING: nada se cancela
    // automaticamente porque el dispositivo puede reconectarse.
    if (!this.devicePresenceService.isOnline(supportRequest.deviceId))
      throw new ConflictException(
        `Device with id ${supportRequest.deviceId} is offline`,
      );

    const assigned = await this.applyTransition(
      this.dataSource.manager,
      id,
      [SupportRequestStatus.WAITING],
      {
        status: SupportRequestStatus.ASSIGNED,
        technicianId: technician.id,
        assignedAt: new Date(),
      },
    );

    // Dos tecnicos pueden haber pulsado ATENDER a la vez: decide el UPDATE
    // condicional, y el segundo no sobreescribe al primero.
    if (!assigned)
      throw new ConflictException(
        `Support request with id ${id} was already taken by another technician`,
      );

    const updated = await this.findByIdOrFail(id);

    this.notifyAssigned(updated, technician);

    // La solicitud sale de la cola `WAITING`: las demas consolas tienen que
    // dejar de ofrecerla. El tecnico que la tomo tambien recibe el aviso, y le
    // sirve igual para reconciliar su vista.
    this.notifyQueueUpdated(updated);

    return this.toTechnicianResponse(updated);
  }

  // ---------------------------------------------------------------------------
  // Eliminacion administrativa (DELETE /devices/:id, DELETE /auth/users/:id)
  // ---------------------------------------------------------------------------

  /**
   * Cierra como `CANCELLED` las solicitudes abiertas (`WAITING`, `ASSIGNED`,
   * `ACCEPTED`) de un dispositivo o de un tecnico que se esta eliminando,
   * DENTRO de la transaccion de la eliminacion. Escribe `closedAt`; el
   * tecnico, `assignedAt` y `respondedAt` se conservan: es su historial.
   *
   * Precondicion: ninguna de ellas tiene una sesion remota viva. La eliminacion
   * de un dispositivo responde `409` si la tiene; la de un tecnico cierra antes
   * sus sesiones vivas, lo que deja sus solicitudes `COMPLETED`. Una solicitud
   * `CANCELLED` con una sesion viva es justo el estado que no debe existir.
   *
   * Bloquea las filas con `FOR UPDATE`, en orden de id, antes de escribir: es
   * el mismo lock que toman la cancelacion desde la tablet y la creacion de la
   * sesion, asi que ninguna de las dos decide a la vez sobre ellas.
   *
   * `noWait`: si otra transaccion tiene bloqueada alguna de esas filas, falla
   * en el acto (`55P03 lock_not_available`) en vez de esperarla. Lo necesita la
   * eliminacion de un dispositivo: entra con la fila del dispositivo bloqueada,
   * y la creacion de una sesion bloquea primero la solicitud y despues el
   * dispositivo. Esperar formaria un ciclo.
   *
   * No avisa a nadie: la transaccion todavia puede deshacerse. Quien llama
   * avisa con `announceCancellations` DESPUES del commit.
   */
  async cancelOpenWithin(
    manager: EntityManager,
    owner: SupportRequestOwner,
    closedAt: Date,
    { noWait = false }: { noWait?: boolean } = {},
  ): Promise<CancelledSupportRequest[]> {
    const query = manager
      .createQueryBuilder(SupportRequest, 'request')
      .where('request.status IN (:...open)', {
        open: [...ACTIVE_SUPPORT_REQUEST_STATUSES],
      })
      .orderBy('request.id', 'ASC')
      .setLock('pessimistic_write');

    if ('deviceId' in owner)
      query.andWhere('request.deviceId = :deviceId', {
        deviceId: owner.deviceId,
      });
    else
      query.andWhere('request.technicianId = :technicianId', {
        technicianId: owner.technicianId,
      });

    if (noWait) query.setOnLocked('nowait');

    const open = await query.getMany();

    if (open.length === 0) return [];

    await manager
      .createQueryBuilder()
      .update(SupportRequest)
      .set({ status: SupportRequestStatus.CANCELLED, closedAt })
      .where('id IN (:...ids)', { ids: open.map(({ id }) => id) })
      .execute();

    return open.map((request) => ({
      id: request.id,
      deviceId: request.deviceId,
      technicianId: request.technicianId,
      previousStatus: request.status,
    }));
  }

  /**
   * Avisos de `cancelOpenWithin`, una vez confirmada la transaccion. Los mismos
   * que una cancelacion desde la tablet:
   *
   * - desde `WAITING`, `support-request:queue-updated` a todas las consolas
   *   (cambio la cola comun);
   * - desde `ASSIGNED`/`ACCEPTED`, `support-request:updated` a su tecnico.
   *
   * La tablet no recibe nada: no existe un evento para eso. Lo ve en su
   * siguiente lectura (`GET /support-requests/current` devuelve `null`) o como
   * `409` si intenta responder a la solicitud.
   */
  announceCancellations(cancelled: readonly CancelledSupportRequest[]): void {
    for (const request of cancelled) {
      const notified: NotifiedSupportRequest = {
        id: request.id,
        status: SupportRequestStatus.CANCELLED,
        technicianId: request.technicianId,
      };

      if (request.previousStatus === SupportRequestStatus.WAITING)
        this.notifyQueueUpdated(notified);
      else this.notifyTechnicianUpdated(notified);
    }
  }

  // ---------------------------------------------------------------------------
  // Interno
  // ---------------------------------------------------------------------------

  /**
   * Bloquea con `FOR SHARE` la fila del dispositivo que abre una solicitud y
   * comprueba que SIGUE habilitado y sin eliminar.
   *
   * `@DeviceAuth()` lo comprobo al empezar la peticion, pero sin lock: una
   * eliminacion o una desactivacion confirmada entre aquella lectura y este
   * INSERT dejaria una solicitud `WAITING` de un dispositivo que ya no la
   * puede atender. Las dos bloquean esta fila con `FOR NO KEY UPDATE` antes de
   * cerrar las solicitudes abiertas:
   *
   * - si llegaron antes, aqui se espera a su commit y se lee el estado nuevo;
   * - si esta llego antes, ellas esperan a este commit y despues VEN la
   *   solicitud nueva y la cierran.
   *
   * Mismos rechazos que `@DeviceAuth()` y que la comprobacion de arriba: para la
   * tablet es lo mismo que si la eliminacion hubiera llegado antes que ella.
   */
  private async lockEnabledDevice(
    manager: EntityManager,
    deviceId: string,
  ): Promise<void> {
    const current = await manager.findOne(Device, {
      where: { id: deviceId },
      lock: { mode: 'pessimistic_read' },
    });

    if (!current || current.deletedAt)
      throw new UnauthorizedException('Token not valid');

    if (!current.isActive)
      throw new ForbiddenException('Device is inactive, talk with an admin');
  }

  /**
   * Transicion pedida por el dispositivo: comprueba la pertenencia y aplica el
   * cambio solo desde los estados permitidos.
   */
  private async runDeviceTransition(
    id: string,
    device: Device,
    from: readonly SupportRequestStatus[],
    changes: SupportRequestTransition,
  ): Promise<SupportRequestResponseDto> {
    const supportRequest = await this.findOwnedByDeviceOrFail(id, device.id);

    const applied = await this.applyTransition(
      this.dataSource.manager,
      id,
      from,
      changes,
    );

    if (!applied)
      throw new ConflictException(
        `Support request with id ${id} cannot change from ${supportRequest.status} to ${changes.status}`,
      );

    // El UPDATE se ejecuta fuera de una transaccion explicita, asi que al volver
    // ya esta confirmado. Solo se llega aqui con una transicion real: repetir la
    // operacion es un `409` y no genera un segundo aviso.
    const updated = await this.findByIdOrFail(id);

    this.notifyTechnicianUpdated(updated);

    return SupportRequestResponseDto.forDevice(updated);
  }

  /**
   * Bloquea la fila de la solicitud del dispositivo autenticado.
   *
   * Es el `SELECT ... FOR UPDATE` que serializa esta transaccion con la
   * creacion de la sesion remota, que bloquea la misma fila. La pertenencia
   * viaja en el WHERE, igual que en `findOwnedByDeviceOrFail`: una solicitud
   * ajena responde `404` y ni siquiera se bloquea.
   *
   * No se piden relaciones a proposito: TypeORM las resolveria con LEFT JOIN y
   * PostgreSQL no admite `FOR UPDATE` sobre el lado nullable de un outer join.
   */
  private async lockOwnedByDeviceOrFail(
    manager: EntityManager,
    id: string,
    deviceId: string,
  ): Promise<SupportRequest> {
    const supportRequest = await manager.findOne(SupportRequest, {
      where: { id, deviceId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!supportRequest)
      throw new NotFoundException(`Support request with id ${id} not found`);

    return supportRequest;
  }

  /**
   * Hay una sesion remota viva nacida de esta solicitud.
   *
   * DECISION: se consulta `RemoteSession` con el `EntityManager` de la
   * transaccion en lugar de inyectar su repositorio o el `RemoteSessionsService`.
   * Un repositorio inyectado ejecutaria la consulta en otra conexion, fuera de
   * la transaccion que sostiene el lock, que es justo lo que hay que evitar; y
   * depender del otro servicio acoplaria los dos dominios. `SupportRequestsModule`
   * no importa `RemoteSessionsModule`: solo se usa la entidad, que ya esta
   * registrada en el `DataSource`.
   */
  private hasLiveRemoteSession(
    manager: EntityManager,
    supportRequestId: string,
  ): Promise<boolean> {
    return manager.exists(RemoteSession, {
      where: {
        supportRequestId,
        status: In([...ACTIVE_REMOTE_SESSION_STATUSES]),
      },
    });
  }

  /**
   * Cambio de estado condicionado al estado actual, en un unico UPDATE.
   *
   * Comprobacion y escritura ocurren en la misma sentencia, asi que dos
   * peticiones simultaneas no pueden aplicar ambas la transicion. Devuelve
   * `false` cuando otra llego antes.
   *
   * Recibe el `EntityManager` para poder ejecutarse dentro de la transaccion de
   * la cancelacion; el resto de transiciones pasan el manager del `DataSource`,
   * que es el comportamiento de siempre.
   */
  private async applyTransition(
    manager: EntityManager,
    id: string,
    from: readonly SupportRequestStatus[],
    changes: SupportRequestTransition,
  ): Promise<boolean> {
    const result = await manager
      .createQueryBuilder()
      .update(SupportRequest)
      .set(changes)
      .where('id = :id', { id })
      .andWhere('status IN (:...from)', { from: [...from] })
      .execute();

    return result.affected === 1;
  }

  private async findByIdOrFail(id: string): Promise<SupportRequest> {
    const supportRequest = await this.supportRequestRepository.findOne({
      where: { id },
      relations: { device: true, technician: true },
    });

    if (!supportRequest)
      throw new NotFoundException(`Support request with id ${id} not found`);

    return supportRequest;
  }

  /**
   * Solicitud del dispositivo autenticado.
   *
   * Conocer un UUID valido no autoriza nada: si la solicitud pertenece a otro
   * dispositivo se responde `404`, igual que si no existiera, para no
   * confirmarle la existencia de solicitudes ajenas.
   */
  private async findOwnedByDeviceOrFail(
    id: string,
    deviceId: string,
  ): Promise<SupportRequest> {
    const supportRequest = await this.supportRequestRepository.findOne({
      where: { id, deviceId },
    });

    if (!supportRequest)
      throw new NotFoundException(`Support request with id ${id} not found`);

    return supportRequest;
  }

  /**
   * Avisa a la tablet de que un tecnico tomo su solicitud.
   *
   * Va por `DeviceRealtimeService`, no por el gateway: este servicio no conoce
   * Socket.IO. Si el aviso no llega (la tablet se desconecto justo despues de
   * comprobar la presencia) la asignacion sigue siendo valida: el estado esta
   * en PostgreSQL y el dispositivo lo recupera con
   * `GET /support-requests/current` al reconectarse.
   */
  private notifyAssigned(
    supportRequest: SupportRequest,
    technician: User,
  ): void {
    const payload: SupportAssignedPayload = {
      supportRequestId: supportRequest.id,
      technician: { id: technician.id, name: technician.fullName },
    };

    this.deviceRealtimeService.emitToDevice(
      supportRequest.deviceId,
      SUPPORT_ASSIGNED_EVENT,
      payload,
    );
  }

  /**
   * Avisa al tecnico asignado de que el dispositivo cambio la solicitud.
   *
   * El destinatario es el `technicianId` persistido, nunca un dato del cliente,
   * y el aviso va a su room personal: tiene que llegar aunque todavia no exista
   * ninguna `RemoteSession` ni se haya hecho `remote-session:join`. Sin tecnico
   * (una cancelacion desde `WAITING`) no hay a quien avisar.
   *
   * El aviso NO es la fuente de verdad ni forma parte de la transicion: si el
   * transporte falla, el estado ya esta en PostgreSQL y no se deshace nada. Por
   * eso el error se registra y no se propaga: convertirlo en un `500` haria creer
   * al dispositivo que su respuesta no quedo guardada.
   */
  private notifyTechnicianUpdated(
    supportRequest: NotifiedSupportRequest,
  ): void {
    if (!supportRequest.technicianId) return;

    const payload: SupportRequestUpdatedPayload = {
      supportRequestId: supportRequest.id,
    };

    try {
      this.technicianRealtimeService.emitToTechnician(
        supportRequest.technicianId,
        SUPPORT_REQUEST_UPDATED_EVENT,
        payload,
      );
    } catch (error) {
      // Solo el id de la solicitud: nada de tokens ni de secretos.
      this.logger.error(
        `Support request ${supportRequest.id} is ${supportRequest.status}, but ${SUPPORT_REQUEST_UPDATED_EVENT} could not be delivered to its technician`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * Avisa a todos los tecnicos y admins conectados de que la cola `WAITING`
   * cambio.
   *
   * Solo se llama despues de una transicion real que entra o sale de `WAITING`
   * (creacion, asignacion, cancelacion desde `WAITING`) y siempre con el cambio
   * ya confirmado en PostgreSQL. Igual que `notifyTechnicianUpdated`, un fallo
   * del transporte se registra y no se propaga: el estado no se deshace y la
   * respuesta HTTP no cambia.
   */
  private notifyQueueUpdated(
    supportRequest: Pick<SupportRequest, 'id' | 'status'>,
  ): void {
    const payload: SupportRequestQueueUpdatedPayload = {
      supportRequestId: supportRequest.id,
    };

    try {
      this.technicianRealtimeService.emitToAllTechnicians(
        SUPPORT_REQUEST_QUEUE_UPDATED_EVENT,
        payload,
      );
    } catch (error) {
      // Solo el id de la solicitud: nada de tokens ni de secretos.
      this.logger.error(
        `Support request ${supportRequest.id} is ${supportRequest.status}, but ${SUPPORT_REQUEST_QUEUE_UPDATED_EVENT} could not be delivered to technicians`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private toTechnicianResponse(
    supportRequest: SupportRequest,
  ): SupportRequestResponseDto {
    return SupportRequestResponseDto.forTechnician(
      supportRequest,
      this.devicePresenceService.isOnline(supportRequest.deviceId),
    );
  }

  private isUniqueViolation(error: unknown): boolean {
    if (!(error instanceof QueryFailedError)) return false;

    // La unica restriccion unica de la tabla es la de solicitud activa por
    // dispositivo, asi que no hace falta distinguir por nombre de indice.
    const driverError = error.driverError as unknown as PostgresError | null;

    return driverError?.code === UNIQUE_VIOLATION;
  }
}
