import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { TokenBucketRateLimiter } from '../../common/token-bucket-rate-limiter';
import { DeviceUpdatesNotifier } from '../device-updates.notifier';
import { DeviceCredential } from '../entities/device-credential.entity';
import { Device } from '../entities/device.entity';
import { describeHandshakeFailure } from '../gateway/device-handshake-error';
import {
  DEVICE_ALIAS_RATE_LIMIT,
  DeviceAliasRateLimitedException,
} from './device-alias.errors';
import { normalizeDeviceAlias } from './device-alias.rules';
import { DeviceAliasResponseDto } from './dto/set-device-alias.dto';

/** La identidad que dejo `@DeviceAuth()`. Nunca sale del body. */
export interface AliasEditor {
  deviceId: string;
  credentialId: string;
}

/**
 * Alta, cambio y baja del alias desde la propia tablet (`PUT /device/alias`).
 *
 * Solo escribe `alias` (y `updatedAt`: es una edicion del dispositivo). No toca
 * la presencia, las solicitudes ni las sesiones: una asistencia activa sigue
 * igual.
 *
 * Se autoriza AL ESCRIBIR, como el diagnostico (ver `DeviceDiagnosticsService`):
 * con la fila bloqueada `FOR NO KEY UPDATE` se vuelve a leer `isActive` y, en
 * otra consulta, que la credencial siga vigente. Una revocacion confirmada antes
 * es `401` sin escribir.
 *
 * Es el mismo lock que toma `PATCH /devices/:id`, asi que dos ediciones nunca se
 * cruzan: la segunda espera el commit de la primera y gana el ULTIMO cambio
 * confirmado, venga de la tablet o de un admin.
 */
@Injectable()
export class DeviceAliasService {
  private readonly logger = new Logger(DeviceAliasService.name);

  private readonly rateLimiter = new TokenBucketRateLimiter(
    DEVICE_ALIAS_RATE_LIMIT,
  );

  constructor(
    private readonly dataSource: DataSource,
    private readonly deviceUpdatesNotifier: DeviceUpdatesNotifier,
  ) {}

  async set(
    editor: AliasEditor,
    requested: string | null,
  ): Promise<DeviceAliasResponseDto> {
    const decision = this.rateLimiter.tryConsume(editor.deviceId, Date.now());

    if (!decision.allowed)
      throw new DeviceAliasRateLimitedException(decision.retryAfterMs);

    const alias = normalizeDeviceAlias(requested);
    let changed: boolean;

    try {
      changed = await this.dataSource.transaction((manager) =>
        this.write(manager, editor, alias),
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;

      // Sin el mensaje del driver: puede llevar la consulta o sus parametros.
      this.logger.error(
        `Could not persist the alias of device ${editor.deviceId}: ${describeHandshakeFailure(error)}`,
      );

      throw new InternalServerErrorException('Please check server logs');
    }

    if (changed) this.deviceUpdatesNotifier.notify(editor.deviceId);

    return { alias };
  }

  /** Devuelve `false` si ya era ese: no se escribe ni se avisa a nadie. */
  private async write(
    manager: EntityManager,
    { deviceId, credentialId }: AliasEditor,
    alias: string | null,
  ): Promise<boolean> {
    const device = await manager.findOne(Device, {
      where: { id: deviceId },
      lock: { mode: 'for_no_key_update' },
    });

    // Mismos rechazos y textos que `@DeviceAuth()`.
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

    if (device.alias === alias) return false;

    await manager.update(Device, { id: deviceId }, { alias });

    return true;
  }
}
