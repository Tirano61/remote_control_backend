import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import {
  ADMIN_SET_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MESSAGE,
  PASSWORD_PATTERN,
} from '../../dto/password.rules';

/**
 * Cambio administrativo de la contrasena de una cuenta
 * (`PATCH /auth/users/:id/password`).
 *
 * Solo la contrasena nueva: cualquier otro campo, `adminPassword` incluido,
 * hace fallar la peticion entera (`forbidNonWhitelisted`). El administrador y
 * la cuenta salen del token y de la ruta, nunca de aqui. No se pide la
 * contrasena anterior de la cuenta ni la del administrador: basta su token de
 * `admin`.
 *
 * Los mensajes de class-validator describen la regla incumplida y nunca
 * incluyen el valor.
 */
export class ChangeUserPasswordDto {
  /**
   * La contrasena nueva: 10 a 50 caracteres, con mayuscula, minuscula y numero
   * o simbolo. Las mismas reglas que valida `POST /auth/login`, de modo que la
   * cuenta puede entrar con ella.
   */
  @IsString()
  @MinLength(ADMIN_SET_PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  @Matches(PASSWORD_PATTERN, { message: PASSWORD_MESSAGE })
  newPassword: string;
}
