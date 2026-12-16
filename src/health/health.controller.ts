import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ReadinessService } from './readiness.service';

/**
 * Estado del backend para quien lo opera: el despliegue, systemd, un monitor.
 *
 * Sin `@Auth()` a proposito: lo consultan procesos sin identidad. Por eso ninguna
 * respuesta dice nada de la version, la configuracion o la base de datos.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  /** El proceso atiende HTTP. No consulta nada mas. */
  @Get()
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Ademas puede usar PostgreSQL, con el esquema que esta version necesita. */
  @Get('ready')
  async ready(): Promise<{ status: 'ready' }> {
    if (!(await this.readiness.isReady()))
      throw new ServiceUnavailableException();

    return { status: 'ready' };
  }
}
