import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager, SelectQueryBuilder } from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import {
  QueryRemoteSessionHistoryDto,
  REMOTE_SESSION_HISTORY_DEFAULT_LIMIT,
  REMOTE_SESSION_HISTORY_DEFAULT_PAGE,
  REMOTE_SESSION_HISTORY_DEFAULT_STATUS,
} from '../dto/query-remote-session-history.dto';
import {
  RemoteSessionHistoryItemDto,
  RemoteSessionHistoryResponseDto,
} from '../dto/remote-session-history-response.dto';
import { RemoteSession } from '../entities/remote-session.entity';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';
import { RemoteSessionHistoryTechnicianForbiddenException } from './remote-session-history.errors';

/**
 * Filtros ya resueltos: el alcance decidido por el backend mas los filtros del
 * cliente, validados y con sus valores por defecto aplicados.
 */
export interface RemoteSessionHistoryCriteria {
  status: RemoteSessionStatus;
  /** `undefined` solo para un `admin` que no filtro por tecnico. */
  technicianId?: string;
  deviceId?: string;
  /** Inclusivo, sobre `createdAt`. */
  dateFrom?: Date;
  /** Exclusivo, sobre `createdAt`. */
  dateTo?: Date;
  page: number;
  limit: number;
}

/**
 * Tecnico cuyo historial puede leer `user` con este `technicianId` pedido.
 *
 * - `admin`: lo que pida; sin filtro, todos los tecnicos (`undefined`).
 * - cualquier otro rol que haya pasado `@Auth()` (hoy solo `tecnico`):
 *   siempre el suyo. Pedir explicitamente otro es `403`, no se ignora ni se
 *   reemplaza en silencio: devolver las sesiones propias bajo un filtro ajeno
 *   haria creer al cliente que esa es la respuesta para el otro tecnico.
 *
 * La identidad sale del token (`user.id`), nunca de la query.
 */
export const resolveHistoryTechnicianScope = (
  user: Pick<User, 'id' | 'roles'>,
  requestedTechnicianId: string | undefined,
): string | undefined => {
  if (user.roles.includes(ValidRoles.admin)) return requestedTechnicianId;

  if (requestedTechnicianId !== undefined && requestedTechnicianId !== user.id)
    throw new RemoteSessionHistoryTechnicianForbiddenException();

  return user.id;
};

/**
 * Valores por defecto, conversion de fechas y alcance.
 *
 * El DTO ya valido cada campo por separado; aqui va lo que depende de dos
 * campos a la vez (el rango) y de la identidad autenticada (el tecnico).
 */
export const resolveHistoryCriteria = (
  query: QueryRemoteSessionHistoryDto,
  user: Pick<User, 'id' | 'roles'>,
): RemoteSessionHistoryCriteria => {
  const dateFrom = query.dateFrom ? new Date(query.dateFrom) : undefined;
  const dateTo = query.dateTo ? new Date(query.dateTo) : undefined;

  // Intervalo semiabierto [dateFrom, dateTo): con dateTo <= dateFrom no hay
  // ningun instante posible. Es un error del cliente, no un listado vacio.
  if (dateFrom && dateTo && dateTo.getTime() <= dateFrom.getTime())
    throw new BadRequestException('dateTo must be later than dateFrom');

  return {
    status: query.status ?? REMOTE_SESSION_HISTORY_DEFAULT_STATUS,
    technicianId: resolveHistoryTechnicianScope(user, query.technicianId),
    deviceId: query.deviceId,
    dateFrom,
    dateTo,
    page: query.page ?? REMOTE_SESSION_HISTORY_DEFAULT_PAGE,
    limit: query.limit ?? REMOTE_SESSION_HISTORY_DEFAULT_LIMIT,
  };
};

/**
 * Historial de asistencias remotas (`GET /remote-sessions/history`).
 *
 * Solo lectura: no bloquea filas, no cambia estados y no emite eventos. Vive
 * aparte de `RemoteSessionsService`, que es el dueno de las transiciones.
 *
 * Todo el trabajo lo hace PostgreSQL: filtros, orden y paginacion van en el
 * SQL (nunca se carga el historial en memoria para recortarlo despues) y el
 * dispositivo y el tecnico salen en la misma consulta, con JOIN, no con una
 * lectura por fila.
 */
@Injectable()
export class RemoteSessionHistoryService {
  constructor(private readonly dataSource: DataSource) {}

  async findHistory(
    query: QueryRemoteSessionHistoryDto,
    user: User,
  ): Promise<RemoteSessionHistoryResponseDto> {
    const criteria = resolveHistoryCriteria(query, user);

    // REPEATABLE READ: la pagina y el total salen de la MISMA foto de la base.
    // En READ COMMITTED cada sentencia ve su propia foto, y un cierre que se
    // confirme entre las dos podria dejar un `total` que no cuadra con las
    // filas devueltas. La transaccion no escribe ni bloquea nada.
    const { rows, total } = await this.dataSource.transaction(
      'REPEATABLE READ',
      async (manager) => {
        const rows = await this.pageQuery(manager, criteria).getMany();
        const total = await this.countQuery(manager, criteria);

        return { rows, total };
      },
    );

    return {
      items: rows.map((row) => RemoteSessionHistoryItemDto.fromEntity(row)),
      page: criteria.page,
      limit: criteria.limit,
      total,
      totalPages: Math.ceil(total / criteria.limit),
    };
  }

  /**
   * Una pagina, con dispositivo y tecnico en la misma consulta.
   *
   * `LIMIT`/`OFFSET` directos y no `take`/`skip`: los dos JOIN son
   * muchos-a-uno obligatorios (cada sesion tiene exactamente un dispositivo y
   * un tecnico), asi que no multiplican filas y no hace falta la subconsulta
   * con `DISTINCT` que TypeORM genera para `take`.
   *
   * Orden determinista: `createdAt DESC` y, a igualdad, `id DESC`. Sin el
   * desempate, dos sesiones con el mismo `createdAt` podrian intercambiarse
   * entre una pagina y la siguiente y una de ellas no aparecer nunca.
   */
  private pageQuery(
    manager: EntityManager,
    criteria: RemoteSessionHistoryCriteria,
  ): SelectQueryBuilder<RemoteSession> {
    const query = manager
      .createQueryBuilder(RemoteSession, 'session')
      .innerJoin('session.device', 'device')
      .innerJoin('session.technician', 'technician')
      // Columnas enumeradas: ni el hash (que ademas es `select: false`), ni
      // email, roles o `tokenVersion` del tecnico, ni las credenciales del
      // dispositivo llegan siquiera a leerse.
      .select([
        'session.id',
        'session.supportRequestId',
        'session.deviceId',
        'session.technicianId',
        'session.status',
        'session.createdAt',
        'session.connectedAt',
        'session.endedAt',
        'session.endedBy',
        'device.id',
        'device.publicId',
        'device.name',
        'device.alias',
        'technician.id',
        'technician.fullName',
      ]);

    return this.applyFilters(query, criteria)
      .orderBy('session.createdAt', 'DESC')
      .addOrderBy('session.id', 'DESC')
      .offset((criteria.page - 1) * criteria.limit)
      .limit(criteria.limit);
  }

  /**
   * Total con los mismos filtros, sin JOIN ni orden: las dos relaciones son
   * NOT NULL con clave ajena, asi que no descartan filas y el conteo es el
   * mismo con o sin ellas.
   */
  private async countQuery(
    manager: EntityManager,
    criteria: RemoteSessionHistoryCriteria,
  ): Promise<number> {
    const query = manager
      .createQueryBuilder(RemoteSession, 'session')
      .select('COUNT(*)', 'total');

    const result = await this.applyFilters(query, criteria).getRawOne<{
      total: string;
    }>();

    // `COUNT(*)` es `bigint` y `pg` lo entrega como texto.
    return Number(result?.total ?? 0);
  }

  /**
   * Filtros, todos como parametros enlazados (nunca concatenados en el SQL).
   *
   * El rango de fechas se aplica sobre `createdAt`: es la unica marca que
   * tienen TODAS las sesiones (una que nunca llego a `ACTIVE` no tiene
   * `connectedAt`, y una viva no tiene `endedAt`), y es tambien la clave del
   * orden, asi que el mismo indice sirve para filtrar y ordenar.
   */
  private applyFilters<T extends SelectQueryBuilder<RemoteSession>>(
    query: T,
    criteria: RemoteSessionHistoryCriteria,
  ): T {
    query.where('session.status = :status', { status: criteria.status });

    if (criteria.technicianId !== undefined)
      query.andWhere('session.technicianId = :technicianId', {
        technicianId: criteria.technicianId,
      });

    if (criteria.deviceId !== undefined)
      query.andWhere('session.deviceId = :deviceId', {
        deviceId: criteria.deviceId,
      });

    if (criteria.dateFrom)
      query.andWhere('session.createdAt >= :dateFrom', {
        dateFrom: criteria.dateFrom,
      });

    if (criteria.dateTo)
      query.andWhere('session.createdAt < :dateTo', {
        dateTo: criteria.dateTo,
      });

    return query;
  }
}
