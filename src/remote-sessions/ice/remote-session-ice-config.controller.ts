import { Controller, Get, Header, Param, ParseUUIDPipe } from '@nestjs/common';
import { Auth } from '../../auth/decorators/auth.decorator';
import { GetUser } from '../../auth/decorators/get-user.decorator';
import { User } from '../../auth/entities/user.entity';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import { IceConfigService } from './ice-config.service';

/**
 * Configuracion ICE de la sesion para la aplicacion del tecnico.
 *
 * Mismos roles que el resto de `/remote-sessions` y misma pertenencia: el
 * tecnico sale del token y la sesion tiene que ser suya, tambien para `admin`.
 *
 * `no-store`: la respuesta puede llevar una credencial, y no debe quedar en la
 * cache del navegador ni en la de un proxy.
 */
@Controller('remote-sessions/:id/ice-config')
@Auth(ValidRoles.admin, ValidRoles.tecnico)
export class RemoteSessionIceConfigController {
  constructor(private readonly iceConfigService: IceConfigService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  find(@Param('id', ParseUUIDPipe) id: string, @GetUser() user: User) {
    return this.iceConfigService.forTechnician(id, user);
  }
}
