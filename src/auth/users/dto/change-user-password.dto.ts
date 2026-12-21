import {
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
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
 * Solo estos dos campos: cualquier otro hace fallar la peticion entera
 * (`forbidNonWhitelisted`). El administrador y la cuenta salen del token y de
 * la ruta, nunca de aqui, y no se pide la contrasena anterior de la cuenta.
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

  /**
   * La contrasena ACTUAL del administrador que hace el cambio. Se comprueba
   * contra su cuenta antes de tocar nada.
   *
   * Basta un texto no vacio de hasta 50 caracteres, sin reglas de formato a
   * proposito: una contrasena que no las cumpla no puede ser la suya y responde
   * lo mismo que cualquier otra equivocada (`403` `ADMIN_PASSWORD_INVALID`), no
   * un `400` que distinga por que. El maximo es el de toda contrasena y acota lo
   * que llega a bcrypt.
   */
  @IsString()
  @IsNotEmpty()
  @MaxLength(PASSWORD_MAX_LENGTH)
  adminPassword: string;
}
