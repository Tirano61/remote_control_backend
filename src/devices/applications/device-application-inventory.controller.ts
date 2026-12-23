import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Auth } from '../../auth/decorators/auth.decorator';
import { ValidRoles } from '../../auth/interfaces/valid-roles';
import { DeviceApplicationsService } from './device-applications.service';

/**
 * Inventario de aplicaciones de un dispositivo, para la consola (User JWT).
 *
 * Es una lectura de la API administrativa de dispositivos: los mismos roles que
 * `GET /devices/:id`. Va en su propio controlador para no cargar a
 * `DevicesController` (ni a sus pruebas) con este servicio; la ruta es la de
 * siempre, bajo `/devices`.
 *
 * La respuesta no lleva `packageId`: solo nombres comerciales del catalogo.
 */
@Controller('devices')
@Auth(ValidRoles.admin, ValidRoles.tecnico)
export class DeviceApplicationInventoryController {
  constructor(
    private readonly deviceApplicationsService: DeviceApplicationsService,
  ) {}

  @Get(':id/applications')
  findForDevice(@Param('id', ParseUUIDPipe) id: string) {
    return this.deviceApplicationsService.findForDevice(id);
  }
}
