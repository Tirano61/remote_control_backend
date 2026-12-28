import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Auth } from '../auth/decorators/auth.decorator';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { User } from '../auth/entities/user.entity';
import { ValidRoles } from '../auth/interfaces/valid-roles';
import { DeviceSearchPipe } from './device-search.pipe';
import { DeviceEnrollmentService } from './device-enrollment.service';
import { DevicesService } from './devices.service';
import { CreateDeviceDto } from './dto/create-device.dto';
import { UpdateDeviceDto } from './dto/update-device.dto';

/**
 * Dispositivos, para usuarios autenticados (User JWT). La tablet tiene su propia
 * identidad y nunca entra por aqui.
 *
 * Leer es de cualquier tecnico: lo necesita para asistir. Administrar (crear,
 * editar, habilitar, deshabilitar, enrolar y eliminar) es solo de `admin`: cada
 * ruta que escribe lleva su propio `@Auth(ValidRoles.admin)`, que prevalece
 * sobre el del controlador.
 */
@Controller('devices')
@Auth(ValidRoles.admin, ValidRoles.tecnico)
export class DevicesController {
  constructor(
    private readonly devicesService: DevicesService,
    private readonly deviceEnrollmentService: DeviceEnrollmentService,
  ) {}

  @Post()
  @Auth(ValidRoles.admin)
  create(@Body() createDeviceDto: CreateDeviceDto) {
    return this.devicesService.create(createDeviceDto);
  }

  /**
   * Incluye `isOnline`, la presencia en tiempo real de cada dispositivo.
   * `?search=` filtra por nombre, alias o `publicId`.
   */
  @Get()
  findAll(@Query('search', DeviceSearchPipe) search?: string) {
    return this.devicesService.findAll(search);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.devicesService.findOne(id);
  }

  /**
   * Dejar el dispositivo inactivo es una revocacion: ver
   * `DevicesService.update`.
   */
  @Patch(':id')
  @Auth(ValidRoles.admin)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateDeviceDto: UpdateDeviceDto,
  ) {
    return this.devicesService.update(id, updateDeviceDto);
  }

  /**
   * Genera el codigo de activacion que el usuario escribira en la tablet.
   * El codigo se devuelve en texto plano una unica vez.
   */
  @Post(':id/enrollment')
  @Auth(ValidRoles.admin)
  createEnrollment(@Param('id', ParseUUIDPipe) id: string) {
    return this.deviceEnrollmentService.createEnrollmentCode(id);
  }

  /**
   * Elimina un dispositivo: borrado logico que conserva su historial, revoca
   * todo lo que tenia la tablet y la desconecta. Ver `DevicesService.remove`.
   *
   * `204` sin cuerpo. El administrador sale del token, solo para el registro.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Auth(ValidRoles.admin)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @GetUser() admin: User,
  ): Promise<void> {
    return this.devicesService.remove(id, admin);
  }
}
