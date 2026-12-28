import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Device } from './device.entity';

/**
 * Ultimo inventario de aplicaciones que el backend ACEPTO de un dispositivo
 * (`PUT /device/applications`). Una fila por dispositivo que informo alguna vez:
 *
 * - sin fila: el dispositivo nunca envio un inventario (`NEVER_REPORTED`);
 * - con fila: `reportedAt` es la hora del backend en que recibio el inventario
 *   vigente, y sus paquetes estan en `device_applications`.
 *
 * Es la cabecera de ese inventario: las filas de `device_applications` cuelgan
 * de ella (clave foranea con `ON DELETE CASCADE`), asi que PostgreSQL impide
 * paquetes sin un inventario recibido. No se toca al desactivar, eliminar
 * (borrado logico) ni re-enrolar el dispositivo, ni cuando pierde la conexion.
 *
 * No es un historial: cada inventario aceptado reemplaza al anterior entero.
 */
@Entity('device_application_inventories')
export class DeviceApplicationInventory {
  @PrimaryColumn('uuid', {
    primaryKeyConstraintName: 'PK_device_application_inventories',
  })
  deviceId: string;

  // Muchos-a-uno y no uno-a-uno a proposito: la columna ya es la clave primaria,
  // y `@OneToOne` agregaria otra restriccion UNIQUE sobre ella.
  @ManyToOne(() => Device, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'deviceId',
    foreignKeyConstraintName: 'FK_device_application_inventories_device',
  })
  device?: Device;

  /**
   * Hora del BACKEND en que recibio el inventario vigente. No es la hora de la
   * tablet ni dice que siga conectada.
   */
  @Column({ type: 'timestamp' })
  reportedAt: Date;
}
