import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/** Un dispositivo eliminado nunca esta habilitado. */
export const DEVICE_DELETED_INACTIVE_CHECK = 'CHK_devices_deleted_inactive';

@Entity('devices')
@Check(
  'CHK_devices_diagnostics_battery_level',
  '"diagnosticsBatteryLevel" BETWEEN 0 AND 100',
)
// Lo garantiza PostgreSQL y no solo `DELETE /devices/:id`: toda comprobacion de
// `isActive` (login, Device JWT, handshake, signaling, sesiones, ICE) rechaza
// tambien a un dispositivo eliminado, aunque no mire `deletedAt`.
@Check(DEVICE_DELETED_INACTIVE_CHECK, '"deletedAt" IS NULL OR NOT "isActive"')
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

  /**
   * Nombre o descripcion ADMINISTRATIVA (ej. `Tablet Tolva 01`, o `Akron -
   * Planta Norte - Balanza 1`). Texto libre: puede llevar cliente, lugar y
   * balanza. Solo lo edita un admin; la tablet nunca.
   */
  @Column('text', { nullable: true })
  name: string | null;

  /**
   * Alias que elige quien usa la tablet (ej. `Balanza Planta Norte`), con
   * `PUT /device/alias`; un admin tambien puede editarlo. Independiente de
   * `name` y `null` si no tiene.
   *
   * Se conserva al desconectarse, actualizar la app, deshabilitar, re-enrolar y
   * eliminar (borrado logico): es del dispositivo, no de la credencial. No es
   * unico ni identifica nada: eso es `publicId`.
   */
  @Column('text', { nullable: true })
  alias: string | null;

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

  /*
   * DIAGNOSTICO BASICO: el ultimo valor de cada dato que publico la propia
   * tablet con `POST /device/diagnostics` (`DeviceDiagnosticsService`). Es
   * informacion orientativa para el tecnico: no autoriza nada.
   *
   * Cada columna es independiente: una publicacion parcial solo reemplaza lo
   * que trae, y `null` significa que ese dato nunca se informo. Ninguna la
   * puede editar un tecnico.
   *
   * `diagnosticsAppVersion` es la version que INFORMA la aplicacion instalada;
   * no reemplaza a `appVersion`, el dato declarado al enrolarse o editado por
   * un tecnico.
   */

  @Column('text', { nullable: true })
  diagnosticsAppVersion: string | null;

  /** Texto (`versionCode` en Android), no un numero. */
  @Column('text', { nullable: true })
  diagnosticsAppBuildNumber: string | null;

  /** 0-100. El rango lo garantiza tambien PostgreSQL. */
  @Column('smallint', { nullable: true })
  diagnosticsBatteryLevel: number | null;

  @Column('bool', { nullable: true })
  diagnosticsIsCharging: boolean | null;

  /**
   * Hora del BACKEND en que recibio y acepto la ultima publicacion. `null`: no
   * hay diagnostico. No dice que el dispositivo este conectado y no se usa para
   * autorizar nada.
   */
  @Column({ type: 'timestamp', nullable: true })
  diagnosticsReportedAt: Date | null;

  /**
   * Momento de la ELIMINACION administrativa (`DELETE /devices/:id`). `null`:
   * no esta eliminado.
   *
   * Es un borrado logico a proposito: la fila se conserva para que las
   * solicitudes y las sesiones remotas de su historial sigan apuntando a un
   * dispositivo con `publicId` y nombre. Un dispositivo eliminado deja de
   * existir para la API administrativa (no se lista, no se lee, no se edita ni
   * se enrola: `404`) y queda inactivo, con sus credenciales y codigos de
   * activacion revocados. Su `publicId` no se reutiliza.
   *
   * No es `@DeleteDateColumn` a proposito: TypeORM filtraria la fila tambien en
   * los JOIN y en las relaciones, y el historial perderia sus filas. Cada
   * consulta administrativa filtra `deletedAt IS NULL` de forma explicita.
   */
  @Column({ type: 'timestamp', nullable: true })
  deletedAt: Date | null;

  @CreateDateColumn({ type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt: Date;
}
