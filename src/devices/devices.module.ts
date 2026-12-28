import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { DeviceAliasController } from './alias/device-alias.controller';
import { DeviceAliasService } from './alias/device-alias.service';
import {
  APPLICATION_CATALOG_ENTRIES,
  ApplicationCatalog,
} from './applications/application-catalog';
import { DeviceApplicationInventoryController } from './applications/device-application-inventory.controller';
import { DeviceApplicationsController } from './applications/device-applications.controller';
import { DeviceApplicationsService } from './applications/device-applications.service';
import { DeviceAuthModule } from './auth/device-auth.module';
import { DeviceEnrollmentController } from './device-enrollment.controller';
import { DeviceEnrollmentService } from './device-enrollment.service';
import { DeviceUpdatesNotifier } from './device-updates.notifier';
import { DevicesController } from './devices.controller';
import { DevicesGateway } from './gateway/devices.gateway';
import { DevicesService } from './devices.service';
import { DeviceDiagnosticsController } from './diagnostics/device-diagnostics.controller';
import { DeviceDiagnosticsService } from './diagnostics/device-diagnostics.service';
import { DeviceApplicationInventory } from './entities/device-application-inventory.entity';
import { DeviceApplication } from './entities/device-application.entity';
import { DeviceEnrollment } from './entities/device-enrollment.entity';
import { Device } from './entities/device.entity';
import { DevicePresenceModule } from './presence/device-presence.module';
import { DeviceRealtimeModule } from './realtime/device-realtime.module';
import { TechnicianRealtimeModule } from '../signaling/realtime/technician-realtime.module';
import { SignalingModule } from '../signaling/signaling.module';
import { RemoteSessionsModule } from '../remote-sessions/remote-sessions.module';
import { IdentityRevocationModule } from '../revocation/identity-revocation.module';
import { SupportRequestsModule } from '../support-requests/support-requests.module';

@Module({
  // `DeviceDiagnosticsController` es de la tablet (`@DeviceAuth()`): recibe su
  // diagnostico basico, que la API administrativa devuelve en `diagnostics`.
  // `DeviceApplicationsController` tambien es de la tablet (su inventario de
  // aplicaciones); `DeviceApplicationInventoryController` lo muestra a la
  // consola en `GET /devices/:id/applications`. `DeviceAliasController` es de la
  // tablet: su propio alias.
  controllers: [
    DevicesController,
    DeviceEnrollmentController,
    DeviceDiagnosticsController,
    DeviceApplicationsController,
    DeviceApplicationInventoryController,
    DeviceAliasController,
  ],
  providers: [
    DevicesService,
    DeviceEnrollmentService,
    DevicesGateway,
    DeviceDiagnosticsService,
    DeviceApplicationsService,
    DeviceAliasService,
    DeviceUpdatesNotifier,
    // El catalogo privado del repositorio, comprobado al arrancar: uno invalido
    // impide arrancar. Las pruebas pueden sustituirlo.
    {
      provide: ApplicationCatalog,
      useFactory: () => new ApplicationCatalog(APPLICATION_CATALOG_ENTRIES),
    },
  ],
  imports: [
    TypeOrmModule.forFeature([
      Device,
      DeviceEnrollment,
      DeviceApplicationInventory,
      DeviceApplication,
    ]),
    // AuthModule aporta Passport/JwtStrategy para poder usar @Auth() en las rutas.
    AuthModule,
    // Identidad propia del dispositivo: emite la credencial al activarse el
    // enrolamiento y expone /device-auth. Su JwtService no sale de ese modulo.
    DeviceAuthModule,
    // Presencia en tiempo real: la alimenta el gateway y la consultan tanto la
    // API administrativa como los flujos que retiran una autorizacion.
    DevicePresenceModule,
    // Salida de eventos hacia las tablets: el gateway registra en ella su
    // namespace para que otros modulos puedan emitir sin depender de el.
    DeviceRealtimeModule,
    // Salida hacia las consolas: `device:updated` cuando se edita un dispositivo.
    TechnicianRealtimeModule,
    // Signaling de WebRTC: el gateway es el extremo "dispositivo" y delega en
    // `SignalingService` toda la validacion y el relay. La dependencia va solo
    // en este sentido; `SignalingModule` no conoce `DevicesModule`.
    SignalingModule,
    // Desactivar o re-enrolar un dispositivo cierra sus sesiones vivas dentro
    // de la misma transaccion. `RemoteSessionsModule` no importa este modulo:
    // no hay ciclo.
    RemoteSessionsModule,
    // Barrera de revocacion: el gateway la consulta en el handshake y en cada
    // mensaje, y la desactivacion y el re-enrolamiento la levantan.
    IdentityRevocationModule,
    // Eliminar un dispositivo cierra sus solicitudes abiertas dentro de la
    // misma transaccion. `SupportRequestsModule` no importa este modulo (solo
    // presencia, realtime y autenticacion del dispositivo): no hay ciclo.
    SupportRequestsModule,
  ],
  exports: [TypeOrmModule, DevicesService],
})
export class DevicesModule {}
