import { SupportRequestTechnicianDto } from '../../support-requests/dto/support-request-response.dto';
import { RemoteSession } from '../entities/remote-session.entity';
import { RemoteSessionEndedBy } from '../enums/remote-session-ended-by.enum';
import { RemoteSessionStatus } from '../enums/remote-session-status.enum';

/**
 * Dispositivo dentro de una fila del historial.
 *
 * Sin `isOnline` a proposito: la presencia es del momento de la consulta y no
 * dice nada de una asistencia pasada.
 */
export class RemoteSessionHistoryDeviceDto {
  id: string;

  publicId: string;

  /** Nombre ACTUAL del dispositivo, no el del momento de la asistencia. */
  name: string | null;

  /** Alias ACTUAL del dispositivo: tampoco es una fotografia historica. */
  alias: string | null;

  static fromEntity(
    device: RemoteSession['device'],
  ): RemoteSessionHistoryDeviceDto {
    return {
      id: device.id,
      publicId: device.publicId,
      name: device.name,
      alias: device.alias,
    };
  }
}

/**
 * Tiempo efectivo de control, en segundos enteros (truncados), o `null`.
 *
 * Se mide desde `connectedAt` (la conexion remota quedo establecida) hasta
 * `endedAt`, asi que NO incluye el tiempo en `CONNECTING`. Es `null` cuando
 * no hay un intervalo real que medir:
 *
 * - la sesion sigue viva (`endedAt` es `null`);
 * - la sesion se cerro sin haber llegado nunca a `ACTIVE` (`connectedAt` es
 *   `null`): no hubo tiempo de control, y presentar `endedAt - createdAt`
 *   como tal seria inventarlo.
 *
 * Las dos marcas las escribe el mismo proceso Node; el `Math.max` solo protege
 * de un ajuste del reloj entre ambas, que de otro modo daria un negativo.
 */
export const activeDurationSeconds = (
  remoteSession: Pick<RemoteSession, 'connectedAt' | 'endedAt'>,
): number | null => {
  const { connectedAt, endedAt } = remoteSession;

  if (!connectedAt || !endedAt) return null;

  return Math.max(
    0,
    Math.floor((endedAt.getTime() - connectedAt.getTime()) / 1000),
  );
};

/**
 * Una sesion remota tal como sale en el historial.
 *
 * Campos enumerados a proposito, igual que `RemoteSessionResponseDto`: nada
 * del usuario aparte de `id` y nombre (ni email, ni roles, ni hash, ni
 * `tokenVersion`), y nada del dispositivo aparte de su identificacion.
 */
export class RemoteSessionHistoryItemDto {
  id: string;

  /** Solicitud que autorizo la sesion. Siempre existe: la columna es NOT NULL. */
  supportRequestId: string;

  status: RemoteSessionStatus;

  /** El tecnico inicio la asistencia (nace `CONNECTING`). */
  createdAt: Date;

  /** La conexion remota quedo establecida (`ACTIVE`). `null` si nunca llego. */
  connectedAt: Date | null;

  /** Cierre. `null` mientras siga viva. */
  endedAt: Date | null;

  /** Quien cerro: `TECHNICIAN`, `DEVICE` o `SYSTEM`. `null` mientras siga viva. */
  endedBy: RemoteSessionEndedBy | null;

  /** Ver `activeDurationSeconds`. */
  activeDurationSeconds: number | null;

  device: RemoteSessionHistoryDeviceDto;

  technician: SupportRequestTechnicianDto;

  /** Requiere `device` (id, publicId, name, alias) y `technician` (id, fullName). */
  static fromEntity(remoteSession: RemoteSession): RemoteSessionHistoryItemDto {
    return {
      id: remoteSession.id,
      supportRequestId: remoteSession.supportRequestId,
      status: remoteSession.status,
      createdAt: remoteSession.createdAt,
      connectedAt: remoteSession.connectedAt,
      endedAt: remoteSession.endedAt,
      endedBy: remoteSession.endedBy,
      activeDurationSeconds: activeDurationSeconds(remoteSession),
      device: RemoteSessionHistoryDeviceDto.fromEntity(remoteSession.device),
      technician: SupportRequestTechnicianDto.fromTechnician(
        remoteSession.technician,
      ),
    };
  }
}

/** Respuesta de `GET /remote-sessions/history`. */
export class RemoteSessionHistoryResponseDto {
  items: RemoteSessionHistoryItemDto[];

  /** Pagina devuelta (la pedida, o 1). */
  page: number;

  /** Tamano de pagina aplicado (el pedido, o 20). */
  limit: number;

  /** Sesiones que cumplen los filtros, en todas las paginas. */
  total: number;

  /** `ceil(total / limit)`; `0` si no hay ninguna. */
  totalPages: number;
}
