/** Si el backend recibio alguna vez el inventario de un dispositivo. */
export enum DeviceApplicationInventoryStatus {
  /** Nunca acepto un inventario de este dispositivo: no se sabe nada. */
  NEVER_REPORTED = 'NEVER_REPORTED',
  /** Tiene un inventario, recibido en `reportedAt`. */
  REPORTED = 'REPORTED',
}

/** Lo que dice el ultimo inventario de una aplicacion del catalogo. */
export enum DeviceApplicationState {
  /** La tablet la consulto y la encontro instalada. */
  INSTALLED = 'INSTALLED',
  /** La tablet la consulto y no la encontro. */
  NOT_DETECTED = 'NOT_DETECTED',
  /**
   * Sin informacion: no hay inventario, o el ultimo no la consulto (esa version
   * de la aplicacion no la conoce). NO significa que no este instalada.
   */
  UNKNOWN = 'UNKNOWN',
}
