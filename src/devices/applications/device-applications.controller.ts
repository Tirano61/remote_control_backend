import { Body, Controller, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { DeviceAuth } from '../auth/decorators/device-auth.decorator';
import { GetDeviceCredentialId } from '../auth/decorators/get-device-credential-id.decorator';
import { GetDevice } from '../auth/decorators/get-device.decorator';
import { DeviceApplicationsService } from './device-applications.service';
import { ReportDeviceApplicationsDto } from './dto/report-device-applications.dto';

/**
 * Inventario de aplicaciones de Balanzas Hook que informa la propia tablet.
 *
 * Protegido entero con `@DeviceAuth()`: solo un Device JWT vigente, nunca el JWT
 * de un tecnico. El dispositivo y la credencial salen del token; el body no
 * acepta ningun identificador. Cuelga de `/device/...` como el diagnostico.
 *
 * `PUT` porque cada inventario reemplaza entero al anterior: repetirlo deja lo
 * mismo.
 */
@Controller('device/applications')
@DeviceAuth()
export class DeviceApplicationsController {
  constructor(
    private readonly deviceApplicationsService: DeviceApplicationsService,
  ) {}

  @Put()
  @HttpCode(HttpStatus.OK)
  report(
    @GetDevice('id') deviceId: string,
    @GetDeviceCredentialId() credentialId: string,
    @Body() dto: ReportDeviceApplicationsDto,
  ) {
    return this.deviceApplicationsService.report(
      { deviceId, credentialId },
      dto,
    );
  }
}
