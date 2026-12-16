import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { DeviceAuth } from '../auth/decorators/device-auth.decorator';
import { GetDeviceCredentialId } from '../auth/decorators/get-device-credential-id.decorator';
import { GetDevice } from '../auth/decorators/get-device.decorator';
import { DeviceDiagnosticsService } from './device-diagnostics.service';
import { PublishDeviceDiagnosticsDto } from './dto/publish-device-diagnostics.dto';

/**
 * Diagnostico basico publicado por la propia tablet.
 *
 * Protegido entero con `@DeviceAuth()`: solo un Device JWT vigente puede
 * publicar, nunca el JWT de un tecnico. El dispositivo y la credencial salen
 * del token; el body no acepta ningun identificador.
 *
 * Cuelga de `/device/...` como las sesiones remotas de la tablet: no es parte
 * de la autenticacion (`/device-auth`) ni de la API administrativa
 * (`/devices`).
 */
@Controller('device/diagnostics')
@DeviceAuth()
export class DeviceDiagnosticsController {
  constructor(
    private readonly deviceDiagnosticsService: DeviceDiagnosticsService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  publish(
    @GetDevice('id') deviceId: string,
    @GetDeviceCredentialId() credentialId: string,
    @Body() dto?: PublishDeviceDiagnosticsDto,
  ) {
    return this.deviceDiagnosticsService.publish(
      { deviceId, credentialId },
      // Con todos los campos opcionales, sin cuerpo la validacion no falla y el
      // DTO llega `undefined`: es como `{}`, un 400, y no un 500.
      dto ?? {},
    );
  }
}
