import { Device } from '../../entities/device.entity';

/** Columnas de `devices` que guardan el ultimo diagnostico. */
export type DeviceDiagnosticsColumns = Pick<
  Device,
  | 'diagnosticsAppVersion'
  | 'diagnosticsAppBuildNumber'
  | 'diagnosticsBatteryLevel'
  | 'diagnosticsIsCharging'
  | 'diagnosticsReportedAt'
>;

/**
 * Ultimo diagnostico conocido de un dispositivo, tal como sale por la API.
 *
 * Es informacion que PUBLICA LA PROPIA TABLET: sirve para orientar al tecnico y
 * nunca autoriza nada (ni sesiones, ni presencia, ni control remoto).
 *
 * Cada campo es el ultimo valor recibido de ese dato, que no tiene por que
 * haber llegado en la misma publicacion que los demas: una publicacion parcial
 * solo reemplaza lo que trae. `null` en un campo: el dispositivo nunca lo
 * informo.
 */
export class DeviceDiagnosticsDto {
  /** Version legible de la aplicacion instalada (`versionName`). */
  appVersion: string | null;

  /** Numero de compilacion, como texto (`versionCode` en Android). */
  appBuildNumber: string | null;

  /** Porcentaje de bateria, de 0 a 100. */
  batteryLevel: number | null;

  /** El dispositivo estaba cargando. */
  isCharging: boolean | null;

  /**
   * Hora del BACKEND en que recibio y acepto la ultima publicacion (ISO 8601).
   * No es la hora de la tablet ni dice que siga conectada (eso es `isOnline`).
   */
  reportedAt: Date;

  /**
   * `null` si el backend nunca acepto un diagnostico de ese dispositivo: asi se
   * distingue "sin diagnostico" de "diagnostico sin un dato concreto".
   */
  static fromEntity(
    device: DeviceDiagnosticsColumns,
  ): DeviceDiagnosticsDto | null {
    if (!device.diagnosticsReportedAt) return null;

    return {
      appVersion: device.diagnosticsAppVersion,
      appBuildNumber: device.diagnosticsAppBuildNumber,
      batteryLevel: device.diagnosticsBatteryLevel,
      isCharging: device.diagnosticsIsCharging,
      reportedAt: device.diagnosticsReportedAt,
    };
  }
}

/** Respuesta de `POST /device/diagnostics`. */
export class PublishDeviceDiagnosticsResponseDto {
  /**
   * `true`: esta publicacion quedo guardada.
   *
   * `false`: no se guardo NADA de ella porque el backend ya tenia un
   * diagnostico recibido DESPUES (una peticion anterior que llego tarde). No es
   * un error ni hay que reintentarla: `diagnostics` es lo que hay guardado.
   */
  applied: boolean;

  /** Diagnostico guardado tras procesar la peticion. */
  diagnostics: DeviceDiagnosticsDto;
}
