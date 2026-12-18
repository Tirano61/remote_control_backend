import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';

/**
 * Representacion de una cuenta en las respuestas administrativas
 * (`POST /auth/register`, `GET /auth/users`, `PATCH /auth/users/:id`).
 *
 * Sin `password`, sin `tokenVersion` y sin token: el administrador no recibe
 * ninguna credencial de las cuentas que administra.
 */
export interface AdministeredUserResponse {
  id: string;
  email: string;
  fullName: string;
  roles: ValidRoles[];
  isActive: boolean;
}

/** Campo a campo, para que una columna nueva no salga por descuido. */
export const toAdministeredUser = (
  user: Pick<User, 'id' | 'email' | 'fullName' | 'roles' | 'isActive'>,
): AdministeredUserResponse => ({
  id: user.id,
  email: user.email,
  fullName: user.fullName,
  roles: user.roles,
  isActive: user.isActive,
});
