import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { LimitByClient } from '../common/client-rate-limit';
import { TokenBucketLimit } from '../common/token-bucket-rate-limiter';
import { DeviceEnrollmentService } from './device-enrollment.service';
import { ActivateDeviceDto } from './dto/activate-device.dto';

/**
 * Activaciones por direccion de origen: 10 seguidas y, despues, 10 por minuto.
 * Se suma al limite de 5 fallos por codigo, que no frena a quien prueba muchos
 * `publicId`, ni a quien solo busca ocupar el pool: cada intento hace un bcrypt
 * con una conexion de PostgreSQL abierta.
 */
export const ENROLLMENT_RATE_LIMIT: TokenBucketLimit = {
  capacity: 10,
  refillIntervalMs: 6_000,
};

/**
 * Endpoint publico de enrolamiento, usado unicamente por la tablet.
 *
 * No lleva `@Auth()` a proposito: el dispositivo todavia no tiene identidad
 * propia y nunca debe usar el JWT de un tecnico. Lo que autoriza la activacion
 * es el codigo temporal que el tecnico genero para ese dispositivo.
 */
@Controller('device-enrollment')
export class DeviceEnrollmentController {
  constructor(
    private readonly deviceEnrollmentService: DeviceEnrollmentService,
  ) {}

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  @LimitByClient(ENROLLMENT_RATE_LIMIT)
  activate(@Body() activateDeviceDto: ActivateDeviceDto) {
    return this.deviceEnrollmentService.activate(activateDeviceDto);
  }
}
