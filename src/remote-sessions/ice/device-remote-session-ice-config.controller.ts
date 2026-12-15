import { Controller, Get, Header, Param, ParseUUIDPipe } from '@nestjs/common';
import { DeviceAuth } from '../../devices/auth/decorators/device-auth.decorator';
import { GetDeviceCredentialId } from '../../devices/auth/decorators/get-device-credential-id.decorator';
import { GetDevice } from '../../devices/auth/decorators/get-device.decorator';
import { IceConfigService } from './ice-config.service';

/**
 * Configuracion ICE de la sesion para la tablet.
 *
 * El dispositivo y la credencial salen del Device JWT; de la URL solo llega la
 * sesion, que tiene que ser del propio dispositivo.
 *
 * `no-store`: ver `RemoteSessionIceConfigController`.
 */
@Controller('device/remote-sessions/:id/ice-config')
@DeviceAuth()
export class DeviceRemoteSessionIceConfigController {
  constructor(private readonly iceConfigService: IceConfigService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  find(
    @Param('id', ParseUUIDPipe) id: string,
    @GetDevice('id') deviceId: string,
    @GetDeviceCredentialId() credentialId: string,
  ) {
    return this.iceConfigService.forDevice(id, { deviceId, credentialId });
  }
}
