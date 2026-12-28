import { Body, Controller, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { DeviceAuth } from '../auth/decorators/device-auth.decorator';
import { GetDeviceCredentialId } from '../auth/decorators/get-device-credential-id.decorator';
import { GetDevice } from '../auth/decorators/get-device.decorator';
import { DeviceAliasService } from './device-alias.service';
import {
  DeviceAliasResponseDto,
  SetDeviceAliasDto,
} from './dto/set-device-alias.dto';

/**
 * El alias que elige quien usa la tablet.
 *
 * Protegido con `@DeviceAuth()`: solo un Device JWT vigente, nunca el de un
 * tecnico o un admin (ellos usan `/devices`). El dispositivo sale del token: no
 * hay forma de nombrar otro.
 */
@Controller('device/alias')
@DeviceAuth()
export class DeviceAliasController {
  constructor(private readonly deviceAliasService: DeviceAliasService) {}

  @Put()
  @HttpCode(HttpStatus.OK)
  set(
    @GetDevice('id') deviceId: string,
    @GetDeviceCredentialId() credentialId: string,
    @Body() dto: SetDeviceAliasDto,
  ): Promise<DeviceAliasResponseDto> {
    return this.deviceAliasService.set({ deviceId, credentialId }, dto.alias);
  }
}
