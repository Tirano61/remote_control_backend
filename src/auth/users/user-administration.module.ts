import { Module } from '@nestjs/common';
import { RemoteSessionsModule } from '../../remote-sessions/remote-sessions.module';
import { IdentityRevocationModule } from '../../revocation/identity-revocation.module';
import { SupportRequestsModule } from '../../support-requests/support-requests.module';
import { AuthModule } from '../auth.module';
import { UserAdministrationController } from './user-administration.controller';
import { UserAdministrationService } from './user-administration.service';
import { UserListService } from './user-list.service';

/**
 * Listado, desactivacion, reactivacion, cambio de contrasena y eliminacion
 * administrativos de usuarios.
 *
 * Modulo aparte de `AuthModule` a proposito: necesita cerrar sesiones remotas
 * (`RemoteSessionsModule`), y `RemoteSessionsModule` ya importa `AuthModule`
 * para `@Auth()`. Meterlo en `AuthModule` crearia un ciclo entre los dos.
 */
@Module({
  controllers: [UserAdministrationController],
  providers: [UserAdministrationService, UserListService],
  imports: [
    // `@Auth()`, la entidad `User` y la estrategia JWT.
    AuthModule,
    // Cierre SYSTEM de las sesiones vivas dentro de la transaccion y avisos.
    RemoteSessionsModule,
    // La barrera de revocacion compartida (una sola instancia).
    IdentityRevocationModule,
    // Eliminar una cuenta cierra las solicitudes que tenia asignadas.
    SupportRequestsModule,
  ],
})
export class UserAdministrationModule {}
