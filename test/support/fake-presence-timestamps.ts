import { Provider } from '@nestjs/common';
import {
  DevicePresenceTimestampColumn,
  DevicePresenceTimestamps,
  DevicePresenceTimestampsService,
} from '../../src/devices/presence/device-presence-timestamps.service';
import { Device } from '../../src/devices/entities/device.entity';

/** Una transicion que la presencia pidio persistir. */
export interface RecordedPresenceTimestamp {
  column: DevicePresenceTimestampColumn;
  deviceId: string;
  at: Date;
}

/**
 * `DevicePresenceTimestampsService` sin PostgreSQL, para las pruebas que montan
 * la presencia con providers sueltos y un repositorio de `Device` simulado.
 *
 * Anota cada transicion que la presencia comunica y la devuelve en
 * `timestampsOf` (lo mas reciente de lo persistido y lo anotado), igual que el
 * servicio real con un `UPDATE` instantaneo. Las escrituras reales (UPDATE
 * condicionado, reintentos) se prueban en
 * `device-presence-timestamps.service.spec.ts` y contra PostgreSQL en
 * `test/presence-timestamps.db-spec.ts`.
 */
export class FakeDevicePresenceTimestamps
  implements
    Pick<
      DevicePresenceTimestampsService,
      'recordConnected' | 'recordDisconnected' | 'timestampsOf'
    >
{
  readonly recorded: RecordedPresenceTimestamp[] = [];

  static provider(fake = new FakeDevicePresenceTimestamps()): Provider {
    return { provide: DevicePresenceTimestampsService, useValue: fake };
  }

  recordConnected(deviceId: string, at: Date): void {
    this.recorded.push({ column: 'lastConnectedAt', deviceId, at });
  }

  recordDisconnected(deviceId: string, at: Date): void {
    this.recorded.push({ column: 'lastDisconnectedAt', deviceId, at });
  }

  timestampsOf(
    device: Pick<Device, 'id' | 'lastConnectedAt' | 'lastDisconnectedAt'>,
  ): DevicePresenceTimestamps {
    return {
      lastConnectedAt: this.latest(
        'lastConnectedAt',
        device.id,
        device.lastConnectedAt,
      ),
      lastDisconnectedAt: this.latest(
        'lastDisconnectedAt',
        device.id,
        device.lastDisconnectedAt,
      ),
    };
  }

  /** Transiciones anotadas de un dispositivo, en orden. */
  of(deviceId: string): RecordedPresenceTimestamp[] {
    return this.recorded.filter((entry) => entry.deviceId === deviceId);
  }

  /** Cuantas escrituras habria pedido la presencia para esa columna. */
  count(column: DevicePresenceTimestampColumn, deviceId?: string): number {
    return this.recorded.filter(
      (entry) =>
        entry.column === column &&
        (deviceId === undefined || entry.deviceId === deviceId),
    ).length;
  }

  clear(): void {
    this.recorded.length = 0;
  }

  private latest(
    column: DevicePresenceTimestampColumn,
    deviceId: string,
    persisted: Date | null,
  ): Date | null {
    return this.recorded
      .filter((entry) => entry.column === column && entry.deviceId === deviceId)
      .reduce<Date | null>(
        (best, { at }) => (!best || at > best ? at : best),
        persisted,
      );
  }
}
