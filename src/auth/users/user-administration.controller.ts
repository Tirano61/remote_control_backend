import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import { LimitByClient } from '../../common/client-rate-limit';
import { TokenBucketLimit } from '../../common/token-bucket-rate-limiter';
import { Auth } from '../decorators/auth.decorator';
import { GetUser } from '../decorators/get-user.decorator';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { ChangeUserPasswordDto } from './dto/change-user-password.dto';
import { QueryUsersDto } from './dto/query-users.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserAdministrationService } from './user-administration.service';
import { UserListService } from './user-list.service';

/**
 * Cambios de contrasena por direccion de origen: 10 seguidos y, despues, 10 por
 * minuto, el ritmo de `POST /auth/login`. Cada uno cuesta un hash bcrypt (que
 * bloquea el proceso unos 70 ms) y una revocacion completa; un admin no necesita
 * mas, y un token robado no puede encadenarlos sin freno.
 */
export const USER_PASSWORD_CHANGE_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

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

  /**
   * Pone una contrasena nueva a cualquier cuenta. Basta el token de `admin`: el
   * body solo lleva `newPassword`. Invalida todo lo que la cuenta obtuvo antes:
   * ver `UserAdministrationService.changePassword`.
   *
   * `204` sin cuerpo: no hay nada que devolver, y menos una credencial.
   *
   * El limite de intentos va ENCIMA de `@Auth()` porque los decoradores se
   * aplican de abajo arriba: sus guards corren despues de los de `@Auth()`, asi
   * que solo cuentan las peticiones de un `admin` autenticado. Sin token, o
   * con uno sin rol, la respuesta es siempre el `401`/`403` de siempre.
   */
  @Patch(':id/password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @LimitByClient(USER_PASSWORD_CHANGE_RATE_LIMIT)
  @Auth(ValidRoles.admin)
  changePassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() changeUserPasswordDto: ChangeUserPasswordDto,
    @GetUser() admin: User,
  ): Promise<void> {
    return this.userAdministrationService.changePassword(
      id,
      changeUserPasswordDto,
      admin,
    );
  }

  /**
   * Elimina una cuenta: borrado logico que conserva su historial y revoca todo
   * lo que la cuenta tenia. Ver `UserAdministrationService.remove`.
   *
   * `204` sin cuerpo. El administrador sale del token, nunca de la peticion.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Auth(ValidRoles.admin)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @GetUser() admin: User,
  ): Promise<void> {
    return this.userAdministrationService.remove(id, admin);
  }
}
