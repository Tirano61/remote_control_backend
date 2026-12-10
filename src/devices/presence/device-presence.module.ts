import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Device } from '../entities/device.entity';
import { IdentityRevocationModule } from '../../revocation/identity-revocation.module';
import { TechnicianRealtimeModule } from '../../signaling/realtime/technician-realtime.module';
import { DevicePresenceTimestampsService } from './device-presence-timestamps.service';
import { DevicePresenceService } from './device-presence.service';

/**
 * Presencia en tiempo real de los dispositivos.
 *
 * Va en su propio modulo para que tanto el gateway como los servicios que
 * retiran una autorizacion puedan usarlo sin dependencias circulares entre
 * ellos.
 *
 * Su unica dependencia es `TechnicianRealtimeModule`, la salida de eventos hacia
 * los tecnicos (`device:presence-updated`). Ese modulo no tiene dependencias, asi
 * que no aparece ningun ciclo con `DevicesGateway` ni con `TechniciansGateway`.
 *
 * `IdentityRevocationModule` (tampoco tiene dependencias) aporta la barrera de
 * revocacion: la presencia cierra los sockets de un dispositivo revocado.
 *
 * `Device` (solo el repositorio, sin `DevicesModule`) es para
 * `DevicePresenceTimestampsService`, que persiste `lastConnectedAt` y
 * `lastDisconnectedAt` en las transiciones que le comunica la presencia.
 * `DevicesService` lo usa para responder esas fechas.
 */
@Module({
  imports: [
    TechnicianRealtimeModule,
    IdentityRevocationModule,
    TypeOrmModule.forFeature([Device]),
  ],
  providers: [DevicePresenceService, DevicePresenceTimestampsService],
  exports: [DevicePresenceService, DevicePresenceTimestampsService],
})
export class DevicePresenceModule {}
