import { DeviceDiagnosticsDto } from '../diagnostics/dto/device-diagnostics.dto';
import { Device } from '../entities/device.entity';
import { DevicePresenceTimestamps } from '../presence/device-presence-timestamps.service';

/**
 * Dispositivo tal como lo ve la API administrativa (tecnicos/admin).
 *
 * Los campos se enumeran a proposito: la entidad puede ganar columnas internas
 * que no deben salir solas por la API, y este DTO deja sitio para datos
 * calculados que no son columnas, como `isOnline`.
 */
export class DeviceResponseDto {
  id: string;

  publicId: string;

  name: string | null;

  /** Alias elegido en la tablet, o `null`. Independiente de `name`. */
  alias: string | null;

  manufacturer: string | null;

  model: string | null;

  androidVersion: string | null;

  appVersion: string | null;

  /** Estado administrativo persistido: el dispositivo esta habilitado. */
  isActive: boolean;

  /**
   * Presencia en tiempo real: el dispositivo tiene al menos un socket
   * autenticado conectado a esta instancia del backend.
   *
   * No es una columna de PostgreSQL y no debe confundirse con `isActive`: un
   * dispositivo habilitado que no esta conectado es `isActive: true` con
   * `isOnline: false`.
   */
  isOnline: boolean;

  /**
   * Ultima conexion Socket.IO autenticada que el backend ACEPTO (ISO 8601), o
   * `null` si nunca se acepto ninguna. Persistente: sobrevive a reinicios.
   *
   * No dice si el dispositivo sigue conectado (eso es `isOnline`).
   */
  lastConnectedAt: Date | null;

  /**
   * Ultima vez que el backend detecto el fin de su presencia (ISO 8601), o
   * `null` si nunca la detecto. Persistente. Hora de deteccion, no de la caida:
   * en un corte silencioso llega tras el timeout del heartbeat. Puede ser
   * anterior a `lastConnectedAt` estando OFFLINE si el backend se detuvo sin
   * cerrar los sockets.
   */
  lastDisconnectedAt: Date | null;

  /**
   * Ultimo diagnostico basico que publico la propia tablet, o `null` si el
   * backend nunca acepto ninguno. Orientativo: no autoriza nada y no dice si el
   * dispositivo esta conectado.
   */
  diagnostics: DeviceDiagnosticsDto | null;

  createdAt: Date;

  /**
   * Ultima edicion del registro. NO cambia por conexiones, desconexiones ni
   * diagnosticos.
   */
  updatedAt: Date;

  static fromEntity(
    device: Device,
    isOnline: boolean,
    presence: DevicePresenceTimestamps,
  ): DeviceResponseDto {
    return {
      id: device.id,
      publicId: device.publicId,
      name: device.name,
      alias: device.alias,
      manufacturer: device.manufacturer,
      model: device.model,
      androidVersion: device.androidVersion,
      appVersion: device.appVersion,
      isActive: device.isActive,
      isOnline,
      lastConnectedAt: presence.lastConnectedAt,
      lastDisconnectedAt: presence.lastDisconnectedAt,
      diagnostics: DeviceDiagnosticsDto.fromEntity(device),
      createdAt: device.createdAt,
      updatedAt: device.updatedAt,
    };
  }
}
