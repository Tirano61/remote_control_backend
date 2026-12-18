import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import { Auth } from '../decorators/auth.decorator';
import { GetUser } from '../decorators/get-user.decorator';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { QueryUsersDto } from './dto/query-users.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserAdministrationService } from './user-administration.service';
import { UserListService } from './user-list.service';

/**
 * El mismo `ValidationPipe` que la query del historial: las reglas del global y
 * ademas `transform`, para recibir `page`, `limit` e `isActive` ya convertidos.
 */
const USERS_QUERY_PIPE = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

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
    private readonly userListService: UserListService,
  ) {}

  /**
   * Cuentas registradas, filtradas y paginadas en PostgreSQL. Sin contrasenas,
   * tokens ni `tokenVersion`.
   */
  @Get()
  @Auth(ValidRoles.admin)
  findAll(@Query(USERS_QUERY_PIPE) query: QueryUsersDto) {
    return this.userListService.findUsers(query);
  }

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
