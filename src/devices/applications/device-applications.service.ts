import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { DeviceNotFoundException } from '../device-administration.errors';
import { DeviceApplicationInventory } from '../entities/device-application-inventory.entity';
import { DeviceApplication } from '../entities/device-application.entity';
import { DeviceCredential } from '../entities/device-credential.entity';
import { Device } from '../entities/device.entity';
import { describeHandshakeFailure } from '../gateway/device-handshake-error';
import { ApplicationCatalog } from './application-catalog';
import {
  DeviceApplicationsRateLimitedException,
  DeviceApplicationsRateLimiter,
  DeviceApplicationsUnknownPackageException,
} from './device-applications.errors';
import {
  DeviceApplicationsResponseDto,
  ReportDeviceApplicationsResponseDto,
  StoredApplication,
} from './dto/device-applications.dto';
import {
  ReportDeviceApplicationsDto,
  ReportedApplicationDto,
} from './dto/report-device-applications.dto';

/**
 * Identidad con la que informa la tablet: la que dejo `@DeviceAuth()` a partir
 * del Device JWT. Nunca sale del body.
 */
export interface ApplicationsReporter {
  deviceId: string;
  credentialId: string;
}

/** Fila de la lectura de la consola: la cabecera y, si hay, un paquete. */
interface InventoryRow {
  reportedAt: Date | null;
  packageId: string | null;
  installed: boolean | null;
  versionName: string | null;
  versionCode: string | null;
}

/**
 * Inventario de aplicaciones de Balanzas Hook de cada dispositivo: lo informa la
 * propia tablet (`PUT /device/applications`) y lo lee la consola
 * (`GET /devices/:id/applications`).
 *
 * Informativo: no autoriza nada, no toca la presencia, las sesiones ni las
 * solicitudes y no emite eventos.
 *
 * QUE SE GUARDA. Cada inventario aceptado REEMPLAZA entero al anterior: su hora
 * de recepcion en `device_application_inventories` y, en `device_applications`,
 * un paquete por cada uno que la tablet consulto, con su resultado. Lo que esa
 * version de la aplicacion no consulto queda sin fila, y la consola lo ve como
 * `UNKNOWN`, nunca como no instalado. Se guarda el `packageId`; el nombre
 * comercial sale del catalogo en cada lectura.
 *
 * AUTORIZACION EN EL MOMENTO DE ESCRIBIR, como el diagnostico: la escritura va en
 * una transaccion que bloquea la fila del dispositivo con `FOR NO KEY UPDATE`
 * (el lock que toman primero la desactivacion, el re-enrolamiento y la
 * eliminacion) y, con el lock concedido, vuelve a leer `isActive` y, en una
 * consulta aparte, que la credencial del token siga vigente. Una revocacion
 * confirmada antes: `401` sin escribir; una escritura que llego antes: queda
 * guardada y la revocacion la espera. Ver `DeviceDiagnosticsService`.
 *
 * ORDEN. `receivedAt` es la hora del backend al empezar a procesar la peticion.
 * Bajo el lock, un inventario se aplica solo si el guardado no se recibio
 * DESPUES; si no, no se escribe nada y se responde `applied: false`. Como cada
 * inventario reemplaza al anterior entero, el resultado es el del ultimo
 * recibido, llegue en el orden que llegue. Dos inventarios del mismo
 * dispositivo nunca escriben a la vez: el lock los pone en fila.
 *
 * `devices.updatedAt` no cambia: un inventario no es una edicion del
 * dispositivo.
 */
@Injectable()
export class DeviceApplicationsService {
  private readonly logger = new Logger(DeviceApplicationsService.name);

  private readonly rateLimiter = new DeviceApplicationsRateLimiter();

  constructor(
    private readonly dataSource: DataSource,
    private readonly catalog: ApplicationCatalog,
  ) {}

  /**
   * Guarda el inventario del dispositivo autenticado.
   *
   * `receivedAt` es la hora de recepcion; por defecto, ahora. Solo las pruebas
   * la fijan, para reproducir una peticion antigua que llega tarde.
   */
  async report(
    reporter: ApplicationsReporter,
    dto: ReportDeviceApplicationsDto,
    receivedAt: Date = new Date(),
  ): Promise<ReportDeviceApplicationsResponseDto> {
    // Antes del limite y de la base: es una validacion mas de la peticion.
    const unknown = dto.applications
      .map(({ packageId }) => packageId)
      .filter((packageId) => !this.catalog.has(packageId));

    if (unknown.length > 0)
      throw new DeviceApplicationsUnknownPackageException(unknown);

    const decision = this.rateLimiter.tryConsume(
      reporter.deviceId,
      receivedAt.getTime(),
    );

    if (!decision.allowed)
      throw new DeviceApplicationsRateLimitedException(decision.retryAfterMs);

    try {
      return await this.dataSource.transaction((manager) =>
        this.write(manager, reporter, dto.applications, receivedAt),
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;

      // Sin el mensaje del driver: puede llevar la consulta o sus parametros.
      this.logger.error(
        `Could not persist the application inventory of device ${reporter.deviceId}: ${describeHandshakeFailure(error)}`,
      );

      throw new InternalServerErrorException('Please check server logs');
    }
  }

  /**
   * Inventario de un dispositivo para la consola. Uno eliminado o inexistente:
   * `404 DEVICE_NOT_FOUND`, como `GET /devices/:id`. Uno deshabilitado si se lee.
   */
  async findForDevice(
    deviceId: string,
  ): Promise<DeviceApplicationsResponseDto> {
    // Una sola sentencia: la cabecera y sus paquetes salen de la misma
    // instantanea, aunque la tablet este enviando otro inventario.
    const rows = await this.dataSource
      .createQueryBuilder()
      .select('inventory.reportedAt', 'reportedAt')
      .addSelect('application.packageId', 'packageId')
      .addSelect('application.installed', 'installed')
      .addSelect('application.versionName', 'versionName')
      .addSelect('application.versionCode', 'versionCode')
      .from(Device, 'device')
      .leftJoin(
        DeviceApplicationInventory,
        'inventory',
        'inventory.deviceId = device.id',
      )
      .leftJoin(
        DeviceApplication,
        'application',
        'application.deviceId = inventory.deviceId',
      )
      .where('device.id = :deviceId', { deviceId })
      .andWhere('device.deletedAt IS NULL')
      .getRawMany<InventoryRow>();

    if (rows.length === 0) throw new DeviceNotFoundException();

    const stored: StoredApplication[] = rows
      .filter(
        (
          row,
        ): row is InventoryRow & { packageId: string; installed: boolean } =>
          row.packageId !== null && row.installed !== null,
      )
      .map(({ packageId, installed, versionName, versionCode }) => ({
        packageId,
        installed,
        versionName,
        versionCode,
      }));

    return DeviceApplicationsResponseDto.from(
      rows[0].reportedAt,
      stored,
      this.catalog,
    );
  }

  private async write(
    manager: EntityManager,
    { deviceId, credentialId }: ApplicationsReporter,
    applications: readonly ReportedApplicationDto[],
    receivedAt: Date,
  ): Promise<ReportDeviceApplicationsResponseDto> {
    const device = await manager.findOne(Device, {
      where: { id: deviceId },
      lock: { mode: 'for_no_key_update' },
    });

    // Mismos rechazos y textos que `@DeviceAuth()`: para la tablet es lo mismo
    // que si la revocacion hubiera llegado antes de su peticion.
    if (!device) throw new UnauthorizedException('Token not valid');

    if (!device.isActive)
      throw new UnauthorizedException('Device is inactive, talk with an admin');

    // Consulta aparte a proposito (ver `DeviceDiagnosticsService`): con el lock
    // ya concedido ve todo lo confirmado antes, tambien una credencial revocada
    // por un re-enrolamiento que solo bloqueo la fila.
    const credentialIsCurrent = await manager.existsBy(DeviceCredential, {
      id: credentialId,
      deviceId,
      revokedAt: IsNull(),
    });

    if (!credentialIsCurrent)
      throw new UnauthorizedException('Token not valid');

    const stored = await manager.findOneBy(DeviceApplicationInventory, {
      deviceId,
    });

    if (stored && stored.reportedAt.getTime() > receivedAt.getTime())
      return { applied: false, reportedAt: stored.reportedAt };

    await manager.upsert(
      DeviceApplicationInventory,
      { deviceId, reportedAt: receivedAt },
      ['deviceId'],
    );
    await manager.delete(DeviceApplication, { deviceId });
    await manager.insert(
      DeviceApplication,
      applications.map((application) => this.toRow(deviceId, application)),
    );

    return { applied: true, reportedAt: receivedAt };
  }

  /** Sin version para lo que no esta instalado: lo garantiza tambien un CHECK. */
  private toRow(
    deviceId: string,
    { packageId, installed, versionName, versionCode }: ReportedApplicationDto,
  ): DeviceApplication {
    return {
      deviceId,
      packageId,
      installed,
      versionName: installed ? (versionName ?? null) : null,
      versionCode: installed ? (versionCode ?? null) : null,
    };
  }
}
