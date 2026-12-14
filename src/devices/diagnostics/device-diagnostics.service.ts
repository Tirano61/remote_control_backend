import {
  BadRequestException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { DeviceCredential } from '../entities/device-credential.entity';
import { Device } from '../entities/device.entity';
import { describeHandshakeFailure } from '../gateway/device-handshake-error';
import {
  DeviceDiagnosticsRateLimitedException,
  DeviceDiagnosticsRateLimiter,
} from './device-diagnostics-rate-limiter';
import {
  DeviceDiagnosticsDto,
  PublishDeviceDiagnosticsResponseDto,
} from './dto/device-diagnostics.dto';
import { PublishDeviceDiagnosticsDto } from './dto/publish-device-diagnostics.dto';

/**
 * Identidad con la que publica la tablet: la que dejo `@DeviceAuth()` a partir
 * del Device JWT. Nunca sale del body.
 */
export interface DiagnosticsPublisher {
  deviceId: string;
  credentialId: string;
}

/** Lecturas de una publicacion que reemplazan el valor guardado. */
type DiagnosticsReadings = Partial<
  Pick<
    Device,
    | 'diagnosticsAppVersion'
    | 'diagnosticsAppBuildNumber'
    | 'diagnosticsBatteryLevel'
    | 'diagnosticsIsCharging'
  >
>;

/**
 * Ultimo diagnostico basico de cada dispositivo, publicado por la propia
 * tablet con `POST /device/diagnostics`.
 *
 * Es informacion SECUNDARIA y solo orientativa: no autoriza sesiones, no toca la
 * presencia ni las sesiones remotas y no emite eventos.
 *
 * AUTORIZACION EN EL MOMENTO DE ESCRIBIR. `@DeviceAuth()` valido el Device JWT
 * al empezar la peticion, pero entre esa lectura y la escritura el dispositivo
 * puede desactivarse o re-enrolarse. Por eso la escritura va en una transaccion
 * corta que:
 *
 * 1. bloquea la fila del dispositivo con `FOR NO KEY UPDATE`, el MISMO lock que
 *    toman primero la desactivacion (`PATCH /devices/:id`) y el re-enrolamiento
 *    (`POST /device-enrollment/activate`) antes de cambiar nada;
 * 2. con el lock ya concedido, vuelve a leer `isActive` (la lectura bloqueante
 *    devuelve la version confirmada mas reciente de la fila) y, en una consulta
 *    NUEVA, que la credencial del token siga siendo la vigente;
 * 3. escribe y confirma.
 *
 * El paso 2 es una consulta aparte a proposito: en READ COMMITTED cada sentencia
 * toma su propia instantanea, asi que la de la credencial ve todo lo confirmado
 * antes de obtener el lock. Una sola sentencia `UPDATE ... WHERE EXISTS (...)`
 * no bastaria: si el re-enrolamiento solo bloqueo la fila sin modificarla, el
 * `UPDATE` que esperaba el lock seguiria con la instantanea anterior y veria
 * vigente la credencial ya revocada.
 *
 * Resultado, sin huecos:
 *
 * - si la revocacion tomo el lock antes, la publicacion espera a su commit y
 *   despues lee el dispositivo inactivo o la credencial revocada: `401`, nada
 *   escrito;
 * - si la publicacion lo tomo antes, la revocacion espera a este commit: el
 *   diagnostico quedo guardado ANTES de que la revocacion se completara, que es
 *   el orden real de los hechos.
 *
 * La barrera en memoria (`IdentityRevocationService`) no hace falta aqui y no
 * serviria: protege registros en memoria (sockets) que se hacen de forma
 * sincrona tras comprobarla, y una escritura confirmada en PostgreSQL no se
 * puede deshacer despues. El punto de serializacion de una escritura es la fila
 * bloqueada, igual que en `POST /remote-sessions`.
 *
 * ORDEN. La hora de recepcion (`receivedAt`) la toma el backend al empezar a
 * procesar la peticion, ya autenticada. Una peticion se aplica solo si no hay
 * guardado un diagnostico recibido DESPUES que ella: asi una peticion vieja que
 * termina tarde (espero el lock, la red la retraso) no pisa una mas reciente.
 * Se comprueba bajo el lock y se repite en el `UPDATE` condicionado
 * (`diagnosticsReportedAt IS NULL OR diagnosticsReportedAt <= receivedAt`), el
 * mismo criterio que las fechas de presencia. Una peticion descartada no
 * escribe nada (ni siquiera los campos que la reciente no traia) y responde
 * `200` con `applied: false`.
 *
 * `updatedAt` NO cambia: un diagnostico no es una edicion del dispositivo.
 */
@Injectable()
export class DeviceDiagnosticsService {
  private readonly logger = new Logger(DeviceDiagnosticsService.name);

  private readonly rateLimiter = new DeviceDiagnosticsRateLimiter();

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Guarda una publicacion del dispositivo autenticado.
   *
   * `receivedAt` es la hora de recepcion; por defecto, ahora. Solo las pruebas
   * la fijan, para reproducir una peticion antigua que llega tarde.
   */
  async publish(
    publisher: DiagnosticsPublisher,
    dto: PublishDeviceDiagnosticsDto,
    receivedAt: Date = new Date(),
  ): Promise<PublishDeviceDiagnosticsResponseDto> {
    const readings = this.readingsOf(dto);

    if (Object.keys(readings).length === 0)
      throw new BadRequestException(
        'At least one of appVersion, appBuildNumber, batteryLevel or isCharging must have a value',
      );

    const decision = this.rateLimiter.tryConsume(
      publisher.deviceId,
      receivedAt.getTime(),
    );

    if (!decision.allowed)
      throw new DeviceDiagnosticsRateLimitedException(decision.retryAfterMs);

    try {
      return await this.dataSource.transaction((manager) =>
        this.write(manager, publisher, readings, receivedAt),
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;

      // Sin el mensaje del driver: puede llevar la consulta o sus parametros.
      this.logger.error(
        `Could not persist diagnostics of device ${publisher.deviceId}: ${describeHandshakeFailure(error)}`,
      );

      throw new InternalServerErrorException('Please check server logs');
    }
  }

  private async write(
    manager: EntityManager,
    { deviceId, credentialId }: DiagnosticsPublisher,
    readings: DiagnosticsReadings,
    receivedAt: Date,
  ): Promise<PublishDeviceDiagnosticsResponseDto> {
    const device = await manager.findOne(Device, {
      where: { id: deviceId },
      lock: { mode: 'for_no_key_update' },
    });

    // Mismos rechazos y textos que `@DeviceAuth()`: para la tablet es lo mismo
    // que si la revocacion hubiera llegado antes de su peticion.
    if (!device) throw new UnauthorizedException('Token not valid');

    if (!device.isActive)
      throw new UnauthorizedException('Device is inactive, talk with an admin');

    const credentialIsCurrent = await manager.existsBy(DeviceCredential, {
      id: credentialId,
      deviceId,
      revokedAt: IsNull(),
    });

    if (!credentialIsCurrent)
      throw new UnauthorizedException('Token not valid');

    const stored = device.diagnosticsReportedAt;

    if (stored && stored.getTime() > receivedAt.getTime())
      return this.superseded(device);

    const values = {
      ...readings,
      diagnosticsReportedAt: receivedAt,
      // Sin esto TypeORM pondria `updatedAt = CURRENT_TIMESTAMP`.
      updatedAt: () => '"updatedAt"',
    } as QueryDeepPartialEntity<Device>;

    const result = await manager
      .createQueryBuilder()
      .update(Device)
      .set(values)
      .where('id = :deviceId', { deviceId })
      .andWhere(
        '("diagnosticsReportedAt" IS NULL OR "diagnosticsReportedAt" <= :receivedAt)',
        { receivedAt },
      )
      .execute();

    // Con la fila bloqueada no deberia pasar; si pasara, lo guardado manda.
    if (result.affected !== 1) {
      const current = await manager.findOneByOrFail(Device, { id: deviceId });
      return this.superseded(current);
    }

    Object.assign(device, readings, { diagnosticsReportedAt: receivedAt });

    return {
      applied: true,
      diagnostics: DeviceDiagnosticsDto.fromEntity(device)!,
    };
  }

  private superseded(device: Device): PublishDeviceDiagnosticsResponseDto {
    return {
      applied: false,
      diagnostics: DeviceDiagnosticsDto.fromEntity(device)!,
    };
  }

  /** Solo los campos con valor: ausente y `null` conservan lo guardado. */
  private readingsOf(dto: PublishDeviceDiagnosticsDto): DiagnosticsReadings {
    const readings: DiagnosticsReadings = {};

    if (dto.appVersion != null) readings.diagnosticsAppVersion = dto.appVersion;
    if (dto.appBuildNumber != null)
      readings.diagnosticsAppBuildNumber = dto.appBuildNumber;
    if (dto.batteryLevel != null)
      readings.diagnosticsBatteryLevel = dto.batteryLevel;
    if (dto.isCharging != null) readings.diagnosticsIsCharging = dto.isCharging;

    return readings;
  }
}
