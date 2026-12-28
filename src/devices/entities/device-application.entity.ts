import {
  Check,
  Column,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { DeviceApplicationInventory } from './device-application-inventory.entity';

/** Una version solo tiene sentido para una aplicacion instalada. */
export const DEVICE_APPLICATION_VERSION_CHECK =
  'CHK_device_applications_version_when_installed';

/**
 * Un paquete que la tablet CONSULTO en su ultimo inventario aceptado, con el
 * resultado de esa consulta. Un paquete que esa version de la aplicacion no
 * consulto no tiene fila: para la consola es "sin informacion", nunca "no
 * instalada".
 *
 * Guarda el `packageId` de Android, nunca el nombre comercial: el nombre sale
 * del catalogo del repositorio (`application-catalog.ts`) en cada lectura, asi
 * que corregirlo corrige tambien los inventarios ya guardados. El `packageId` no
 * sale nunca por las respuestas de la consola.
 *
 * Las filas de un dispositivo se reemplazan TODAS juntas con cada inventario
 * aceptado, en la misma transaccion que su cabecera
 * (`device_application_inventories`), de la que cuelgan.
 */
@Entity('device_applications')
@Check(
  DEVICE_APPLICATION_VERSION_CHECK,
  '"installed" OR ("versionName" IS NULL AND "versionCode" IS NULL)',
)
export class DeviceApplication {
  @PrimaryColumn('uuid', {
    primaryKeyConstraintName: 'PK_device_applications',
  })
  deviceId: string;

  /** `applicationId` de Android (ej. `com.dramirez.jaguar2`). Dato interno. */
  @PrimaryColumn('text', {
    primaryKeyConstraintName: 'PK_device_applications',
  })
  packageId: string;

  @ManyToOne(() => DeviceApplicationInventory, {
    nullable: false,
    onDelete: 'CASCADE',
  })
  @JoinColumn({
    name: 'deviceId',
    referencedColumnName: 'deviceId',
    foreignKeyConstraintName: 'FK_device_applications_inventory',
  })
  inventory?: DeviceApplicationInventory;

  /**
   * `true`: la tablet encontro el paquete instalado. `false`: lo consulto y no
   * lo encontro.
   */
  @Column('bool')
  installed: boolean;

  /** `versionName` de Android. `null`: desconocida, o no instalada. */
  @Column('text', { nullable: true })
  versionName: string | null;

  /** `versionCode` de Android, como texto decimal. `null`: igual que arriba. */
  @Column('text', { nullable: true })
  versionCode: string | null;
}
