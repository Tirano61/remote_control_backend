import {
  BeforeInsert,
  BeforeUpdate,
  Column,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { ValidRoles } from '../interfaces/valid-roles';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('text', { unique: true })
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
   * (`PATCH /auth/users/:id/password` y `npm run reset:admin-password`). Es una
   * invariante de la que depende `PATCH /auth/users/:id/password`: que la
   * generacion no cambie prueba que la contrasena tampoco. Una via nueva que
   * escriba `password` tiene que respetarla.
   *
   * No es un secreto, pero tampoco forma parte de la representacion publica
   * del usuario: `AuthService` la quita de sus respuestas.
   */
  @Column('int', { default: 0 })
  tokenVersion: number;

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
