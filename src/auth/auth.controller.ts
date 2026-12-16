import {
  Controller,
  Get,
  Header,
  Post,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { CreateUserDto } from './dto/create_user.dto';
import { LoginUserDto } from './dto/login_user.dto';
import { GetUser } from './decorators/get-user.decorator';
import { Auth } from './decorators/auth.decorator';
import { ValidRoles } from './interfaces/valid-roles';
import { User } from './entities/user.entity';
import { LimitByClient } from '../common/client-rate-limit';
import { TokenBucketLimit } from '../common/token-bucket-rate-limiter';

/**
 * Logins por direccion de origen: 10 seguidos y, despues, 10 por minuto. Deja
 * sitio a varias personas detras de la misma conexion y a sus equivocaciones.
 */
export const LOGIN_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Alta administrativa de usuarios. No es autorregistro: los usuarios
   * representan personal autorizado, asi que solo un admin puede crearlos.
   */
  @Post('register')
  @Auth(ValidRoles.admin)
  createUser(@Body() createUserDto: CreateUserDto) {
    return this.authService.createUser(createUserDto);
  }

  // Autenticar no crea un recurso: 200, no el 201 por defecto de POST.
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @LimitByClient(LOGIN_RATE_LIMIT)
  loginUser(@Body() loginUserDto: LoginUserDto) {
    return this.authService.loginUser(loginUserDto);
  }

  /**
   * Valida el token actual y devuelve el usuario con un token renovado.
   * Util para que el cliente compruebe la sesion al arrancar.
   *
   * `no-store`: la respuesta lleva un token y no debe quedar en la cache en
   * disco del navegador.
   */
  @Get('check-status')
  @Header('Cache-Control', 'no-store')
  @Auth()
  checkAuthStatus(@GetUser() user: User) {
    return this.authService.checkAuthStatus(user);
  }
}
