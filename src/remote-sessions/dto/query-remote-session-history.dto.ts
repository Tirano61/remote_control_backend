import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsISO8601,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';

/** Pagina por defecto del historial. */
export const REMOTE_SESSION_HISTORY_DEFAULT_PAGE = 1;

/** Tamano de pagina por defecto del historial. */
export const REMOTE_SESSION_HISTORY_DEFAULT_LIMIT = 20;

/** Tamano de pagina maximo: nunca se devuelve el historial entero de una vez. */
export const REMOTE_SESSION_HISTORY_MAX_LIMIT = 100;

/**
 * Pagina maxima aceptada.
 *
 * La paginacion es por OFFSET: PostgreSQL tiene que recorrer y descartar todas
 * las filas anteriores a la pagina pedida. El tope evita que una sola peticion
 * le haga recorrer millones de entradas del indice (100 x 10 000 = 1 000 000).
 */
export const REMOTE_SESSION_HISTORY_MAX_PAGE = 10_000;

/** Estado por defecto: el historial son las sesiones ya terminadas. */
export const REMOTE_SESSION_HISTORY_DEFAULT_STATUS = RemoteSessionStatus.CLOSED;

/**
 * Fecha y hora RFC 3339 con zona OBLIGATORIA (`Z` o `+hh:mm` / `-hh:mm`).
 *
 * Sin zona, `2026-12-01T00:00:00` seria la medianoche de la zona del proceso
 * Node, que el cliente no conoce; una fecha sola (`2026-12-01`) seria la de UTC.
 * Las dos lecturas son ambiguas para el cliente, asi que se rechazan con `400`.
 */
const RFC3339_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

const DATE_TIME_MESSAGE =
  '$property must be an RFC 3339 date-time with an explicit offset, e.g. 2026-12-01T00:00:00Z';

/**
 * Query de `GET /remote-sessions/history`.
 *
 * Todo es opcional. Los parametros llegan como texto y se convierten con
 * `@Type(() => Number)`: el controlador aplica a este DTO un `ValidationPipe`
 * con `transform: true` (el global no transforma), asi que el servicio recibe
 * numeros ya validados.
 *
 * Con `forbidNonWhitelisted`, un parametro desconocido (`?sort=...`,
 * `?userId=...`) es `400`, no se ignora.
 */
export class QueryRemoteSessionHistoryDto {
  /** Pagina, empezando en 1. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REMOTE_SESSION_HISTORY_MAX_PAGE)
  page?: number;

  /** Sesiones por pagina. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REMOTE_SESSION_HISTORY_MAX_LIMIT)
  limit?: number;

  /**
   * Estado exacto. Sin filtro: `CLOSED`.
   *
   * `CONNECTING` y `ACTIVE` se pueden pedir de forma explicita, pero nunca se
   * mezclan con el historial cerrado: cada consulta devuelve un unico estado.
   */
  @IsOptional()
  @IsEnum(RemoteSessionStatus)
  status?: RemoteSessionStatus;

  /** Solo sesiones de este dispositivo (UUID interno, no el `publicId`). */
  @IsOptional()
  @IsUUID()
  deviceId?: string;

  /**
   * Solo sesiones de este tecnico.
   *
   * Un `admin` puede pedir cualquiera. Un `tecnico` solo puede omitirlo o
   * mandar su propio id: cualquier otro valor es `403`. No se confia en el:
   * el alcance lo decide `RemoteSessionHistoryService` a partir del token.
   */
  @IsOptional()
  @IsUUID()
  technicianId?: string;

  /** Limite inferior INCLUSIVO sobre `createdAt`. */
  @IsOptional()
  @Matches(RFC3339_DATE_TIME, { message: DATE_TIME_MESSAGE })
  @IsISO8601({ strict: true })
  dateFrom?: string;

  /** Limite superior EXCLUSIVO sobre `createdAt`. */
  @IsOptional()
  @Matches(RFC3339_DATE_TIME, { message: DATE_TIME_MESSAGE })
  @IsISO8601({ strict: true })
  dateTo?: string;
}
