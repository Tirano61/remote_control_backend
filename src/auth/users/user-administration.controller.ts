import { Body, Controller, Param, ParseUUIDPipe, Patch } from '@nestjs/common';
import { Auth } from '../decorators/auth.decorator';
import { GetUser } from '../decorators/get-user.decorator';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserAdministrationService } from './user-administration.service';

/**
 * Administracion de cuentas de usuario. Solo `admin`.
 *
 * Vive bajo `/auth` junto al alta (`POST /auth/register`), que es la otra
 * operacion administrativa sobre usuarios.
 */
@Controller('auth/users')
export class UserAdministrationController {
  constructor(
    private readonly userAdministrationService: UserAdministrationService,
  ) {}

  /**
   * Desactiva o reactiva una cuenta. Desactivar es una REVOCACION inmediata:
   * ver `UserAdministrationService.update`.
   *
   * El administrador sale del token, nunca del body.
   */
  @Patch(':id')
  @Auth(ValidRoles.admin)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateUserDto: UpdateUserDto,
    @GetUser() admin: User,
  ) {
    return this.userAdministrationService.update(id, updateUserDto, admin);
  }
}
