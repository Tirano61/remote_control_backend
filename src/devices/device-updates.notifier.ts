import { Injectable, Logger } from '@nestjs/common';
import { TechnicianRealtimeService } from '../signaling/realtime/technician-realtime.service';

/**
 * Aviso a todos los tecnicos y admins conectados de que se edito un dispositivo
 * (nombre, alias, datos tecnicos o estado administrativo).
 *
 * Un disparador de invalidacion, como `device:presence-updated`: la web vuelve a
 * leer por REST, que sigue siendo la fuente de verdad.
 */
export const DEVICE_UPDATED_EVENT = 'device:updated';

/** Solo el id interno: ni el alias ni ningun otro valor nuevo. */
export interface DeviceUpdatedPayload {
  deviceId: string;
}

/**
 * Emite `device:updated`. Se llama DESPUES del commit y solo si algo cambio.
 *
 * Un fallo del transporte se registra y no se propaga: la edicion ya esta
 * confirmada.
 */
@Injectable()
export class DeviceUpdatesNotifier {
  private readonly logger = new Logger(DeviceUpdatesNotifier.name);

  constructor(
    private readonly technicianRealtimeService: TechnicianRealtimeService,
  ) {}

  notify(deviceId: string): void {
    const payload: DeviceUpdatedPayload = { deviceId };

    try {
      this.technicianRealtimeService.emitToAllTechnicians(
        DEVICE_UPDATED_EVENT,
        payload,
      );
    } catch (error) {
      this.logger.error(
        `Device ${deviceId} was updated, but ${DEVICE_UPDATED_EVENT} could not be delivered to technicians`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }
}
