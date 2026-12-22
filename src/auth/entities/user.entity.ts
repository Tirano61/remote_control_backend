import {
  BeforeInsert,
  BeforeUpdate,
  Check,
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { ValidRoles } from '../interfaces/valid-roles';

/** Indice unico parcial: un email, una cuenta NO eliminada. */
export const USER_LIVE_EMAIL_INDEX = 'IDX_users_email_live';

/** Una cuenta eliminada nunca esta activa. */
export const USER_DELETED_INACTIVE_CHECK = 'CHK_users_deleted_inactive';

@Entity('users')
// Unico solo entre las cuentas no eliminadas: el email de una cuenta eliminada
// queda libre para una nueva, y la eliminada conserva el suyo en el historial.
// Sigue siendo la unica restriccion de unicidad de la tabla (`AuthService`
// traduce su violacion a `USER_EMAIL_TAKEN`).
@Index(USER_LIVE_EMAIL_INDEX, ['email'], {
  unique: true,
  where: '"deletedAt" IS NULL',
})
// Lo garantiza PostgreSQL: toda comprobacion de `isActive` (login, User JWT,
// handshake, signaling, creacion de sesiones) rechaza tambien a una cuenta
// eliminada, aunque no mire `deletedAt`.
@Check(USER_DELETED_INACTIVE_CHECK, '"deletedAt" IS NULL OR NOT "isActive"')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('text')
  email: string;

  @Column('text', {
    select: false,
  })
  password: string;

  @Column('text')
  fullName: string;

  @Column('bool', {
    default: true,
  })
  isActive: boolean;

  @Column('text', {
    array: true,
    default: [ValidRoles.user],
  })
  roles: ValidRoles[];

  /**
   * Generacion de los User JWT de esta cuenta.
   *
   * Cada token lleva la generacion vigente al firmarse, y un token solo vale
   * mientras coincida con esta columna. `PATCH /auth/users/:id` la incrementa
   * en cada cambio efectivo de `isActive`, en la misma transaccion: asi un
   * token emitido antes de una desactivacion no vuelve a servir aunque la
   * cuenta se reactive. Hay que iniciar sesion otra vez.
   *
   * Todo cambio de `password` la incrementa tambien, en el mismo UPDATE
   * (`PATCH /auth/users/:id/password` y `npm run reset:admin-password`): es lo
   * que deja sin valor los tokens obtenidos con la contrasena anterior. Una via
   * nueva que escriba `password` tiene que hacer lo mismo.
   *
   * No es un secreto, pero tampoco forma parte de la representacion publica
   * del usuario: `AuthService` la quita de sus respuestas.
   */
  @Column('int', { default: 0 })
  tokenVersion: number;

  /**
   * Momento de la ELIMINACION administrativa (`DELETE /auth/users/:id`).
   * `null`: no esta eliminada.
   *
   * Borrado logico a proposito: las sesiones remotas y las solicitudes que
   * atendio siguen apuntando a esta fila (nombre incluido), y la clave foranea
   * `RESTRICT` de `remote_sessions.technicianId` nunca se dispara. Una cuenta
   * eliminada deja de existir para la API (no se lista ni se administra: `404`,
   * no inicia sesion), queda inactiva, con una generacion de token nueva y una
   * contrasena que no corresponde a ninguna.
   *
   * No es `@DeleteDateColumn`: TypeORM filtraria la fila tambien en los JOIN
   * del historial. Cada consulta que tiene que ignorarla lo dice explicitamente.
   */
  @Column({ type: 'timestamp', nullable: true })
  deletedAt: Date | null;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  created_at: Date;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updated_at: Date;

  @BeforeInsert()
  checkFieldsBeforeInsert() {
    this.email = this.email.toLocaleLowerCase().trim();
  }

  @BeforeUpdate()
  checkFieldsBeforeUpdate() {
    this.checkFieldsBeforeInsert();
  }
}
