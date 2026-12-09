import { IsBoolean } from 'class-validator';

/**
 * Cambio administrativo de una cuenta de usuario.
 *
 * Solo el estado administrativo, a proposito: esto no es una gestion completa
 * de usuarios. Roles, email, nombre y contrasena no se modifican por aqui, y
 * cualquier otra propiedad hace fallar la peticion entera
 * (`forbidNonWhitelisted`).
 */
export class UpdateUserDto {
  @IsBoolean()
  isActive: boolean;
}
