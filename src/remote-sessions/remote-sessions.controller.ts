import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import { Auth } from '../auth/decorators/auth.decorator';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { User } from '../auth/entities/user.entity';
import { ValidRoles } from '../auth/interfaces/valid-roles';
import { CreateRemoteSessionDto } from './dto/create-remote-session.dto';
import { QueryRemoteSessionHistoryDto } from './dto/query-remote-session-history.dto';
import { RemoteSessionHistoryService } from './history/remote-session-history.service';
import { RemoteSessionsService } from './remote-sessions.service';

/**
 * `ValidationPipe` propio de la query del historial.
 *
 * El global (`main.ts`) valida pero no transforma: entregaria `page` y `limit`
 * como texto. Este aplica las mismas reglas (`whitelist`,
 * `forbidNonWhitelisted`) y ademas entrega el DTO convertido, con `page` y
 * `limit` ya numericos. Solo afecta a este parametro.
 */
const HISTORY_QUERY_PIPE = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

/**
 * Sesiones remotas vistas desde la aplicacion del tecnico.
 *
 * Los tecnicos son usuarios del sistema: se protege con el mecanismo unico del
 * proyecto, `@Auth(...roles)`. El rol solo decide quien puede llamar; la
 * pertenencia de cada sesion la comprueba el servicio, tambien para `admin`.
 * Unica excepcion: `GET /remote-sessions/history`, de solo lectura, donde un
 * `admin` puede consultar las sesiones de cualquier tecnico.
 */
@Controller('remote-sessions')
@Auth(ValidRoles.admin, ValidRoles.tecnico)
export class RemoteSessionsController {
  constructor(
    private readonly remoteSessionsService: RemoteSessionsService,
    private readonly remoteSessionHistoryService: RemoteSessionHistoryService,
  ) {}

  /**
   * El tecnico pulsa "Iniciar asistencia" sobre una solicitud aceptada.
   *
   * El body lleva solo `supportRequestId`. El dispositivo sale de la solicitud
   * y el tecnico del token.
   */
  @Post()
  create(
    @Body() createRemoteSessionDto: CreateRemoteSessionDto,
    @GetUser() user: User,
  ) {
    return this.remoteSessionsService.create(createRemoteSessionDto, user);
  }

  /**
   * Sesion viva del propio tecnico, o `remoteSession: null` si no tiene.
   *
   * Es con lo que la Flutter Web se recupera tras un F5 o al reabrirse, sin
   * tener que confiar en un `remoteSessionId` guardado en el navegador. No
   * tener sesion es lo normal, no un error: responde `200`, no `404`.
   *
   * DECLARADA ANTES QUE `:id` A PROPOSITO: Nest resuelve las rutas en el orden
   * en que se declaran, asi que al reves `current` entraria por `:id` (y, con
   * el `ParseUUIDPipe`, acabaria en un `400`).
   */
  @Get('current')
  findCurrent(@GetUser('id') technicianId: string) {
    return this.remoteSessionsService.findCurrentForTechnician(technicianId);
  }

  /**
   * Historial de asistencias, paginado y filtrado en PostgreSQL.
   *
   * Por defecto, las sesiones `CLOSED`, de la mas reciente a la mas antigua.
   * Un `tecnico` ve solo las suyas; un `admin` las de cualquier tecnico. Es la
   * unica lectura de este controlador en la que `admin` no se limita a sus
   * propias sesiones, y es solo eso, una lectura: cerrar o activar una sesion
   * ajena sigue respondiendo `404`.
   *
   * DECLARADA ANTES QUE `:id`, por el mismo motivo que `current`.
   */
  @Get('history')
  findHistory(
    @Query(HISTORY_QUERY_PIPE) query: QueryRemoteSessionHistoryDto,
    @GetUser() user: User,
  ) {
    return this.remoteSessionHistoryService.findHistory(query, user);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string, @GetUser() user: User) {
    return this.remoteSessionsService.findOneForTechnician(id, user);
  }

  /**
   * El tecnico informa de que WebRTC quedo conectado: `CONNECTING -> ACTIVE`.
   *
   * Sin `@Body()` a proposito, igual que el cierre: el cuerpo ni siquiera se
   * lee, asi que no hay forma de sugerir un `status`, un `connectedAt` ni otro
   * tecnico. La sesion sale del path y el tecnico del token.
   *
   * Responde `200` y no `201`: no crea nada, cambia el estado de una sesion que
   * ya existe. Es idempotente, asi que un reintento sobre una sesion ya
   * `ACTIVE` vuelve a responder `200` con la misma sesion.
   */
  @Post(':id/activate')
  @HttpCode(HttpStatus.OK)
  activate(@Param('id', ParseUUIDPipe) id: string, @GetUser() user: User) {
    return this.remoteSessionsService.activateByTechnician(id, user);
  }

  /**
   * El tecnico finaliza la asistencia: la sesion pasa a `CLOSED` y su solicitud
   * a `COMPLETED`, en la misma transaccion.
   *
   * Si la sesion ya estaba cerrada responde `409` y no altera el cierre que
   * llego antes.
   */
  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  close(@Param('id', ParseUUIDPipe) id: string, @GetUser() user: User) {
    return this.remoteSessionsService.closeByTechnician(id, user);
  }
}
