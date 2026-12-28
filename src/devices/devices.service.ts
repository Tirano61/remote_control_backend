import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  DataSource,
  EntityManager,
  IsNull,
  QueryFailedError,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { randomInt } from 'crypto';
import { User } from '../auth/entities/user.entity';
import { escapeLikePattern, folded } from '../common/sql-text-search';
import { normalizeDeviceAlias } from './alias/device-alias.rules';
import { DeviceCredentialsService } from './auth/device-credentials.service';
import {
  DeviceActiveAssistanceException,
  DeviceNotFoundException,
  DeviceRevocationIncompleteException,
} from './device-administration.errors';
import { DeviceUpdatesNotifier } from './device-updates.notifier';
import { CreateDeviceDto } from './dto/create-device.dto';
import { DeviceResponseDto } from './dto/device-response.dto';
import { UpdateDeviceDto } from './dto/update-device.dto';
import { Device } from './entities/device.entity';
import { DevicePresenceTimestampsService } from './presence/device-presence-timestamps.service';
import { revokePendingEnrollments } from './pending-enrollments';
import { DevicePresenceService } from './presence/device-presence.service';
import { RemoteSessionsService } from '../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../revocation/identity-revocation.service';
import {
  CancelledSupportRequest,
  SupportRequestsService,
} from '../support-requests/support-requests.service';

/** Forma minima del error que devuelve el driver de PostgreSQL. */
interface PostgresError {
  code?: string;
  detail?: string;
  constraint?: string;
}

/** unique_violation */
const UNIQUE_VIOLATION = '23505';

/** lock_not_available: un `FOR UPDATE NOWAIT` encontro la fila bloqueada. */
const LOCK_NOT_AVAILABLE = '55P03';

/** Lo que la eliminacion deja decidido para despues del commit. */
type RemovalOutcome =
  | { alreadyDeleted: true }
  | { alreadyDeleted: false; cancelled: CancelledSupportRequest[] };

@Injectable()
export class DevicesService {
  private readonly logger = new Logger(DevicesService.name);

  /** Reintentos ante una colision de `publicId` al insertar. */
  private static readonly PUBLIC_ID_MAX_ATTEMPTS = 5;

  constructor(
    @InjectRepository(Device)
    private readonly deviceRepository: Repository<Device>,

    private readonly devicePresenceService: DevicePresenceService,

    private readonly devicePresenceTimestampsService: DevicePresenceTimestampsService,

    private readonly dataSource: DataSource,

    private readonly remoteSessionsService: RemoteSessionsService,

    private readonly identityRevocationService: IdentityRevocationService,

    private readonly supportRequestsService: SupportRequestsService,

    private readonly deviceCredentialsService: DeviceCredentialsService,

    private readonly deviceUpdatesNotifier: DeviceUpdatesNotifier,
  ) {}

  async create(createDeviceDto: CreateDeviceDto): Promise<DeviceResponseDto> {
    for (
      let attempt = 1;
      attempt <= DevicesService.PUBLIC_ID_MAX_ATTEMPTS;
      attempt++
    ) {
      const device = this.deviceRepository.create({
        ...this.withNormalizedAlias(createDeviceDto),
        publicId: this.generatePublicId(),
      });

      try {
        return this.toResponse(await this.deviceRepository.save(device));
      } catch (error) {
        // La unicidad la garantiza Postgres; si chocamos, reintentamos con otro publicId.
        const isRetriableCollision =
          this.isPublicIdCollision(error) &&
          attempt < DevicesService.PUBLIC_ID_MAX_ATTEMPTS;

        if (!isRetriableCollision) this.handleDBError(error);
      }
    }

    throw new InternalServerErrorException(
      'Could not generate a unique public id, please retry',
    );
  }

  /**
   * Los eliminados no salen: para la API administrativa ya no existen.
   *
   * `search`, si viene, es parte del nombre, del alias o del `publicId`.
   */
  async findAll(search?: string): Promise<DeviceResponseDto[]> {
    const devices =
      search === undefined
        ? await this.deviceRepository.find({
            where: { deletedAt: IsNull() },
            order: { createdAt: 'DESC' },
          })
        : await this.searchQuery(search).getMany();

    return devices.map((device) => this.toResponse(device));
  }

  /**
   * Sin distinguir mayusculas ni acentos, como `GET /auth/users`. El `publicId`
   * se encuentra tambien sin sus guiones (`384729`), que es como se dicta; solo
   * si lo buscado son unicamente digitos y separadores.
   */
  private searchQuery(search: string): SelectQueryBuilder<Device> {
    const pattern = `'%' || ${folded('CAST(:search AS text)')} || '%'`;
    const digits = search.replace(/[\s.-]/g, '');

    return this.deviceRepository
      .createQueryBuilder('device')
      .where('device.deletedAt IS NULL')
      .andWhere(
        new Brackets((match) => {
          for (const column of ['name', 'alias', 'publicId'])
            match.orWhere(`${folded(`device."${column}"`)} LIKE ${pattern}`, {
              search: escapeLikePattern(search),
            });

          if (/^\d+$/.test(digits))
            match.orWhere(
              `REPLACE(device."publicId", '-', '') LIKE '%' || CAST(:digits AS text) || '%'`,
              { digits },
            );
        }),
      )
      .orderBy('device.createdAt', 'DESC');
  }

  async findOne(id: string): Promise<DeviceResponseDto> {
    return this.toResponse(await this.findEntity(id));
  }

  /**
   * Dispositivo como entidad, para el resto de servicios del modulo.
   * La API administrativa usa `findOne`, que ademas resuelve la presencia.
   *
   * Uno eliminado responde igual que uno inexistente.
   */
  async findEntity(id: string): Promise<Device> {
    const device = await this.deviceRepository.findOneBy({
      id,
      deletedAt: IsNull(),
    });

    if (!device) throw new DeviceNotFoundException();

    return device;
  }

  /**
   * Edicion administrativa. Si el dispositivo queda inactivo, es una
   * REVOCACION y se aplica en este orden:
   *
   * 1. Transaccion: bloquea la fila del dispositivo (`FOR NO KEY UPDATE`),
   *    escribe los cambios, invalida sus codigos de activacion pendientes y
   *    cierra con `endedBy: SYSTEM` sus sesiones vivas (sesion CLOSED +
   *    solicitud COMPLETED). O se confirma todo o nada.
   * 2. Commit. Desde aqui ningun handshake ni ninguna revalidacion lo da por
   *    activo, y `POST /remote-sessions` ya no puede abrirle otra sesion (espera
   *    a este lock y despues lee `isActive = false`).
   * 3. En el mismo tick, sin `await`: avisa `remote-session:closed` a los dos
   *    extremos y levanta la barrera de revocacion, que cierra todos sus sockets
   *    registrados e invalida cualquier handshake u operacion de signaling que
   *    hubiera leido el estado anterior.
   *
   * La revocacion queda CONFIRMADA cuando termina el paso 3, antes de responder
   * `200`. Ver `docs/REALTIME.md`, "Revocation".
   *
   * Desactivar un dispositivo que ya estaba inactivo repite los pasos sin
   * efecto: no hay sesiones vivas que cerrar ni sockets que barrer.
   *
   * Reactivarlo no devuelve nada de lo anterior. Los codigos ya quedaron
   * invalidados al desactivarlo; se vuelve a comprobar al reactivarlo por si la
   * desactivacion se hizo por fuera del backend (SQL). La credencial vigente no
   * se revoca al desactivar: el mismo `deviceSecret` vuelve a servir.
   *
   * Si la edicion cambio algo, tras el commit se avisa `device:updated` a las
   * consolas. No es una revocacion: editar el nombre o el alias no toca los
   * sockets ni la asistencia en curso. El alias lo puede estar cambiando tambien
   * la tablet: el lock de la fila los ordena y gana el ultimo confirmado.
   */
  async update(
    id: string,
    updateDeviceDto: UpdateDeviceDto,
  ): Promise<DeviceResponseDto> {
    const { updated, closed, changed } = await this.dataSource.transaction(
      async (manager) => {
        // Serializa con `RemoteSessionsService.create` (FOR SHARE sobre esta
        // fila) y con el re-enrolamiento (este mismo lock).
        const device = await manager.findOne(Device, {
          where: { id },
          lock: { mode: 'for_no_key_update' },
        });

        // Eliminado = inexistente: un PATCH nunca lo devuelve a la vida.
        if (!device || device.deletedAt) throw new DeviceNotFoundException();

        const before = { ...device };
        const changes = this.withNormalizedAlias(updateDeviceDto);

        // `merge` solo aplica los campos presentes en el DTO, igual que
        // `preload`.
        manager.merge(Device, device, changes);

        const saved = await this.save(manager, device);

        const now = new Date();

        if (!saved.isActive || !before.isActive)
          await revokePendingEnrollments(manager, id, now);

        const closedSessions = saved.isActive
          ? []
          : await this.remoteSessionsService.closeLiveSessionsWithin(
              manager,
              { deviceId: id },
              now,
            );

        return {
          updated: saved,
          closed: closedSessions,
          changed: (Object.keys(changes) as (keyof UpdateDeviceDto)[]).some(
            (field) => before[field] !== saved[field],
          ),
        };
      },
    );

    // Un socket ya abierto no vuelve a comprobar la autorizacion por si mismo:
    // si el dispositivo queda deshabilitado hay que cerrar sus conexiones ahora
    // y no esperar a que venza su Device JWT. Primero el aviso de cierre (aun
    // llega a la tablet), despues la barrera, que la desconecta.
    if (!updated.isActive) {
      this.remoteSessionsService.announceSystemClosures(closed);
      this.identityRevocationService.revoke(RevocableIdentityKind.DEVICE, id);
    }

    if (changed) this.deviceUpdatesNotifier.notify(id);

    return this.toResponse(updated);
  }

  /**
   * Eliminacion administrativa (`DELETE /devices/:id`). Pensada para quitar un
   * dispositivo que sobra, por ejemplo uno duplicado por error, sin tocar los
   * demas ni el historial.
   *
   * Es un borrado LOGICO (`deletedAt`): sus solicitudes y sesiones remotas
   * historicas siguen apuntando a la fila, con su `publicId` y su nombre. Nada
   * se borra de PostgreSQL.
   *
   * 1. Transaccion:
   *    - bloquea la fila del dispositivo con `FOR NO KEY UPDATE`, el lock de la
   *      desactivacion, el re-enrolamiento, la generacion de codigos, el
   *      diagnostico y el alta de solicitudes desde la tablet: ninguno se cruza
   *      con la eliminacion;
   *    - si tiene una sesion `CONNECTING` o `ACTIVE`, `409`
   *      `DEVICE_ACTIVE_ASSISTANCE` y no cambia nada: una asistencia en curso
   *      no se corta desde aqui;
   *    - cierra como `CANCELLED` sus solicitudes abiertas. Sin esperar: si una
   *      esta bloqueada por otra transaccion (una sesion naciendo, la tablet
   *      cancelando), tambien `409 DEVICE_ACTIVE_ASSISTANCE`;
   *    - invalida sus codigos de activacion pendientes y revoca su credencial:
   *      nada de lo que tenia la tablet vuelve a autenticar;
   *    - escribe `deletedAt` y `isActive = false`.
   *    O se confirma todo o nada.
   * 2. Commit, y en el mismo tick: los avisos de las solicitudes cerradas y la
   *    barrera de revocacion, que cierra sus sockets e invalida cualquier
   *    handshake o mensaje en vuelo.
   * 3. `204`, o `500 DEVICE_REVOCATION_INCOMPLETE` si algun efecto de la
   *    barrera fallo: la eliminacion ya esta confirmada y repetir el `DELETE`
   *    vuelve a aplicar la barrera (y responde `404`, porque ya no existe).
   *
   * No avisa a nadie de la eliminacion en si: si el dispositivo estaba
   * conectado, el cierre de sus sockets produce el `device:presence-updated`
   * de siempre, y la consola vuelve a leer `GET /devices`.
   */
  async remove(id: string, actor: User): Promise<void> {
    const outcome = await this.dataSource.transaction(
      async (manager): Promise<RemovalOutcome> => {
        const device = await manager.findOne(Device, {
          where: { id },
          lock: { mode: 'for_no_key_update' },
        });

        if (!device) throw new DeviceNotFoundException();

        if (device.deletedAt) return { alreadyDeleted: true };

        if (
          await this.remoteSessionsService.hasLiveSessionWithin(manager, {
            deviceId: id,
          })
        )
          throw new DeviceActiveAssistanceException();

        const now = new Date();

        const cancelled = await this.cancelOpenRequests(manager, id, now);

        await revokePendingEnrollments(manager, id, now);
        await this.deviceCredentialsService.revokeActiveCredentials(
          manager,
          id,
          now,
        );

        await manager
          .createQueryBuilder()
          .update(Device)
          .set({ deletedAt: now, isActive: false })
          .where('id = :id', { id })
          .execute();

        return { alreadyDeleted: false, cancelled };
      },
    );

    if (outcome.alreadyDeleted) {
      // Ya no existe. Se vuelve a levantar la barrera por si la eliminacion
      // anterior respondio `DEVICE_REVOCATION_INCOMPLETE`: es seguro repetirla.
      const failures = this.identityRevocationService.revoke(
        RevocableIdentityKind.DEVICE,
        id,
      );

      this.logger.warn(
        `Device ${id} was already deleted; realtime revocation repeated by admin ${actor.id}` +
          (failures > 0 ? ` with ${failures} failed step(s)` : ''),
      );

      if (failures > 0) throw new DeviceRevocationIncompleteException();

      throw new DeviceNotFoundException();
    }

    this.supportRequestsService.announceCancellations(outcome.cancelled);

    const failures = this.identityRevocationService.revoke(
      RevocableIdentityKind.DEVICE,
      id,
    );

    // Quien, sobre que dispositivo y que solicitudes. Solo ids: nada del
    // secreto, de los codigos ni de los tokens.
    this.logger.warn(
      `Device ${id} deleted by admin ${actor.id}: ` +
        `${outcome.cancelled.length} open support request(s) cancelled` +
        (outcome.cancelled.length > 0
          ? ` (${outcome.cancelled.map((request) => request.id).join(', ')})`
          : '') +
        `; credentials and activation codes revoked; realtime access revoked` +
        (failures > 0 ? ` with ${failures} failed step(s)` : ''),
    );

    if (failures > 0) throw new DeviceRevocationIncompleteException();
  }

  /**
   * `SupportRequestsService.cancelOpenWithin` sin esperar locks: una fila
   * bloqueada significa que una asistencia del dispositivo esta cambiando en
   * este momento, y esperarla podria formar un ciclo con la creacion de una
   * sesion (que bloquea la solicitud antes que el dispositivo).
   */
  private async cancelOpenRequests(
    manager: EntityManager,
    deviceId: string,
    now: Date,
  ): Promise<CancelledSupportRequest[]> {
    try {
      return await this.supportRequestsService.cancelOpenWithin(
        manager,
        { deviceId },
        now,
        { noWait: true },
      );
    } catch (error) {
      if (this.getPostgresError(error)?.code === LOCK_NOT_AVAILABLE)
        throw new DeviceActiveAssistanceException();

      throw error;
    }
  }

  /**
   * Anade a la respuesta la presencia en tiempo real.
   *
   * `isOnline` se calcula en cada lectura desde `DevicePresenceService`: es
   * estado de conexion, no una columna de la base de datos.
   *
   * `lastConnectedAt` / `lastDisconnectedAt` son columnas, pero se leen a traves
   * de `DevicePresenceTimestampsService`: una transicion recien observada cuyo
   * `UPDATE` aun no termino ya sale en la respuesta. Solo memoria: ninguna
   * consulta extra por dispositivo.
   */
  private toResponse(device: Device): DeviceResponseDto {
    return DeviceResponseDto.fromEntity(
      device,
      this.devicePresenceService.isOnline(device.id),
      this.devicePresenceTimestampsService.timestampsOf(device),
    );
  }

  /**
   * Los cambios con el alias como se guarda; ausente sigue ausente.
   *
   * Sin cuerpo, el DTO llega `undefined` (todos sus campos son opcionales): es
   * como `{}`.
   */
  private withNormalizedAlias(
    dto: CreateDeviceDto | UpdateDeviceDto | undefined,
  ): UpdateDeviceDto {
    return dto?.alias === undefined
      ? { ...dto }
      : { ...dto, alias: normalizeDeviceAlias(dto.alias) };
  }

  private async save(manager: EntityManager, device: Device): Promise<Device> {
    try {
      return await manager.save(Device, device);
    } catch (error) {
      this.handleDBError(error);
    }
  }

  /**
   * Genera un identificador publico legible con formato `384-729-142`.
   * Solo es un identificador: no sirve como credencial del dispositivo.
   */
  private generatePublicId(): string {
    const group = () => randomInt(0, 1000).toString().padStart(3, '0');
    return `${group()}-${group()}-${group()}`;
  }

  private isPublicIdCollision(error: unknown): boolean {
    const pgError = this.getPostgresError(error);

    if (pgError?.code !== UNIQUE_VIOLATION) return false;

    return `${pgError.constraint ?? ''} ${pgError.detail ?? ''}`.includes(
      'publicId',
    );
  }

  private getPostgresError(error: unknown): PostgresError | undefined {
    if (!(error instanceof QueryFailedError)) return undefined;

    return error.driverError as unknown as PostgresError;
  }

  private handleDBError(error: unknown): never {
    const pgError = this.getPostgresError(error);

    if (pgError?.code === UNIQUE_VIOLATION)
      throw new BadRequestException(pgError.detail);

    this.logger.error(error);

    throw new InternalServerErrorException('Please check server logs');
  }
}
