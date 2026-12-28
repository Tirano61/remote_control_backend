import { DeviceApplication } from '../../entities/device-application.entity';
import { ApplicationCatalog } from '../application-catalog';
import {
  DeviceApplicationInventoryStatus,
  DeviceApplicationState,
} from '../enums/device-application-state.enum';

/** Respuesta de `PUT /device/applications`, para la tablet. */
export class ReportDeviceApplicationsResponseDto {
  /**
   * `true`: este inventario es ahora el guardado.
   *
   * `false`: no se guardo NADA de el, porque el backend ya tenia un inventario
   * recibido DESPUES (una peticion anterior que llego tarde). No es un error ni
   * hay que reintentarla.
   */
  applied: boolean;

  /** Hora del backend en que recibio el inventario que queda guardado. */
  reportedAt: Date;
}

/** Lo que se guarda de un paquete y hace falta para mostrarlo. */
export type StoredApplication = Pick<
  DeviceApplication,
  'packageId' | 'installed' | 'versionName' | 'versionCode'
>;

/**
 * Una aplicacion del catalogo vista en el inventario de un dispositivo.
 *
 * Sin `packageId` a proposito: es un dato interno entre la tablet y el backend.
 */
export class DeviceApplicationDto {
  /** Nombre comercial, del catalogo del backend en el momento de la lectura. */
  name: string;

  state: DeviceApplicationState;

  /** `versionName` informado. Solo con `INSTALLED`; `null`: desconocida. */
  versionName: string | null;

  /** `versionCode` informado, como texto. Solo con `INSTALLED`; `null`: desconocido. */
  versionCode: string | null;
}

/**
 * Inventario de aplicaciones de un dispositivo, para la consola
 * (`GET /devices/:id/applications`).
 *
 * Es el ULTIMO inventario que la tablet envio, no un historial: `reportedAt` dice
 * de cuando es. Los nombres, en cambio, son los del catalogo actual.
 */
export class DeviceApplicationsResponseDto {
  status: DeviceApplicationInventoryStatus;

  /**
   * Hora del backend en que recibio el inventario guardado (la ultima
   * comprobacion). `null` solo con `NEVER_REPORTED`.
   */
  reportedAt: Date | null;

  /**
   * Una entrada por cada aplicacion del catalogo, ordenadas por nombre. Las que
   * el inventario no consulto (o todas, sin inventario) van como `UNKNOWN`.
   */
  applications: DeviceApplicationDto[];

  /**
   * Arma la respuesta. Un paquete guardado que ya no esta en el catalogo no se
   * muestra.
   */
  static from(
    reportedAt: Date | null,
    stored: readonly StoredApplication[],
    catalog: ApplicationCatalog,
  ): DeviceApplicationsResponseDto {
    const byPackageId = new Map(
      stored.map((application) => [application.packageId, application]),
    );

    return {
      status:
        reportedAt === null
          ? DeviceApplicationInventoryStatus.NEVER_REPORTED
          : DeviceApplicationInventoryStatus.REPORTED,
      reportedAt,
      applications: catalog.applications.map(({ packageId, name }) => {
        const found =
          reportedAt === null ? undefined : byPackageId.get(packageId);

        if (!found)
          return {
            name,
            state: DeviceApplicationState.UNKNOWN,
            versionName: null,
            versionCode: null,
          };

        return found.installed
          ? {
              name,
              state: DeviceApplicationState.INSTALLED,
              versionName: found.versionName,
              versionCode: found.versionCode,
            }
          : {
              name,
              state: DeviceApplicationState.NOT_DETECTED,
              versionName: null,
              versionCode: null,
            };
      }),
    };
  }
}
