import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('devices')
export class Device {
  /** Identificador interno, usado para las relaciones de base de datos. */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * Identificador publico legible (ej. `384-729-142`).
   * Lo genera el backend y la unicidad la garantiza la base de datos.
   * NO es una credencial: identifica al dispositivo, no lo autentica.
   */
  @Column('text', { unique: true })
  publicId: string;

  /** Nombre descriptivo asignado por el tecnico (ej. `Tablet Tolva 01`). */
  @Column('text', { nullable: true })
  name: string | null;

  @Column('text', { nullable: true })
  manufacturer: string | null;

  @Column('text', { nullable: true })
  model: string | null;

  @Column('text', { nullable: true })
  androidVersion: string | null;

  @Column('text', { nullable: true })
  appVersion: string | null;

  /**
   * Estado administrativo: indica si el dispositivo esta habilitado.
   * No representa la presencia/conexion (ONLINE / OFFLINE).
   */
  @Column('bool', { default: true })
  isActive: boolean;

  /**
   * Ultima vez que el backend ACEPTO un socket autenticado de este dispositivo
   * en `/devices` (ya pasada la barrera de revocacion, justo al registrarlo en
   * la presencia). Se escribe una vez por socket aceptado, nunca por ping ni por
   * mensaje.
   *
   * `null`: nunca se acepto una conexion desde que existe la columna.
   *
   * No es la presencia actual (esa es `isOnline`, en memoria) ni la hora de
   * desconexion. Lo escribe `DevicePresenceTimestampsService`.
   */
  @Column({ type: 'timestamp', nullable: true })
  lastConnectedAt: Date | null;

  /**
   * Ultima vez que el backend detecto el FIN de la presencia del dispositivo:
   * se cerro su ultimo socket autenticado (ONLINE -> OFFLINE) o una revocacion
   * cerro todos los que tenia. No se escribe si le queda otro socket vivo.
   *
   * Es la hora de DETECCION: en una caida silenciosa (Wi-Fi, half-open) llega
   * despues del timeout del heartbeat, no en el instante en que la tablet dejo
   * de responder. Si el proceso del backend muere sin cerrar los sockets no se
   * escribe nada: entonces puede quedar anterior a `lastConnectedAt` aunque el
   * dispositivo este OFFLINE.
   *
   * `null`: nunca se detecto una desconexion desde que existe la columna.
   */
  @Column({ type: 'timestamp', nullable: true })
  lastDisconnectedAt: Date | null;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
