import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { RemoteSession } from '../../remote-sessions/entities/remote-session.entity';
import { RemoteSessionsService } from '../../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { hashPassword, verifyPassword } from '../password';
import {
  AdministeredUserResponse,
  toAdministeredUser,
} from './administered-user';
import { ChangeUserPasswordDto } from './dto/change-user-password.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import {
  AdminPasswordInvalidException,
  UserRevocationIncompleteException,
  UserSelfDeactivationException,
} from './user-administration.errors';

/** Lo que la transaccion deja decidido para despues del commit. */
interface UpdateOutcome {
  user: User;
  /** `isActive` cambio de verdad (no era ya el valor pedido). */
  changed: boolean;
  /** Hay que revocar la identidad en tiempo real despues del commit. */
  revokes: boolean;
  /** Sesiones cerradas con SYSTEM dentro de la transaccion. */
  closed: RemoteSession[];
}

/**
 * Desactivacion, reactivacion y cambio de contrasena administrativos de
 * usuarios.
 *
 * La desactivacion es la operacion que el Prompt 37 dejo pendiente: hasta
 * entonces un tecnico solo podia desactivarse por fuera del backend (SQL), y su
 * revocacion esperaba a su siguiente mensaje de tiempo real. Aqui la revocacion
 * se aplica ENTERA antes de responder, con la misma arquitectura que la
 * desactivacion de un dispositivo (`DevicesService.update`) y la MISMA barrera
 * (`IdentityRevocationService`): no hay una segunda.
 *
 * El cambio de contrasena (Prompt 51) es la misma revocacion con otra escritura:
 * la cuenta sigue activa, pero nada de lo que obtuvo con la contrasena anterior
 * (tokens, sockets, la sesion remota en curso) sigue valiendo.
 */
@Injectable()
export class UserAdministrationService {
  private readonly logger = new Logger(UserAdministrationService.name);

  constructor(
    private readonly dataSource: DataSource,

    private readonly remoteSessionsService: RemoteSessionsService,

    private readonly identityRevocationService: IdentityRevocationService,
  ) {}

  /**
   * Cambia `isActive` de una cuenta. Solo lo llama un `admin` (`@Auth`).
   *
   * 1. Transaccion:
   *    - bloquea con `FOR NO KEY UPDATE`, en UNA sentencia y en orden de id, la
   *      fila de la cuenta y la del administrador que la cambia;
   *    - comprueba, con su fila bloqueada, que el administrador SIGUE activo,
   *      con la misma generacion de token y con rol `admin` (otra desactivacion
   *      simultanea pudo quitarselo);
   *    - si se desactiva: nadie se desactiva a si mismo (`409`);
   *    - si `isActive` cambia: lo escribe e incrementa `tokenVersion`, de modo
   *      que ningun token anterior vuelve a servir;
   *    - si la cuenta queda inactiva, o se acaba de reactivar: cierra con
   *      `endedBy: SYSTEM` sus sesiones vivas como tecnico (sesion CLOSED +
   *      solicitud COMPLETED).
   *    O se confirma todo o nada.
   * 2. Commit. Desde aqui ningun handshake, ninguna revalidacion y ningun
   *    `POST /remote-sessions` la da por autorizada: los tres releen la fila, y
   *    la creacion de sesiones espera a este lock (`FOR SHARE`).
   * 3. En el mismo tick, sin `await`: `remote-session:closed` a los dos
   *    extremos de cada sesion cerrada y despues la barrera de revocacion, que
   *    cierra todos sus sockets e invalida cualquier handshake, join u
   *    operacion de signaling que hubiera leido el estado anterior.
   * 4. `200`, solo si el paso 3 termino entero. Si algun efecto de la barrera
   *    fallo, `500` con `USER_REVOCATION_INCOMPLETE`: el cambio esta guardado y
   *    repetir la peticion vuelve a aplicar la revocacion.
   *
   * Desactivar una cuenta ya inactiva repite los pasos 1-3 sin cambiar
   * `isActive` ni `tokenVersion`: si quedaba algo de una desactivacion hecha
   * por fuera del backend (una sesion viva, un socket), se cierra; si no, no
   * hay nada que cerrar ni que avisar. Reactivar una cuenta ya activa no hace
   * nada.
   *
   * La reactivacion tambien revoca: una cuenta que estaba inactiva no tiene
   * sockets ni sesiones legitimos, asi que lo que hubiera es un resto de una
   * desactivacion hecha por SQL. Tras reactivar, el tecnico tiene que iniciar
   * sesion de nuevo, y nada de lo anterior (sesiones, tokens, sockets) vuelve.
   */
  async update(
    id: string,
    updateUserDto: UpdateUserDto,
    actor: User,
  ): Promise<AdministeredUserResponse> {
    const { isActive } = updateUserDto;

    const outcome = await this.dataSource.transaction(
      async (manager): Promise<UpdateOutcome> => {
        const locked = await this.lockAccounts(manager, [id, actor.id]);
        const target = locked.find((user) => user.id === id);

        if (!target)
          throw new NotFoundException(`User with id ${id} not found`);

        this.assertActorStillAdmin(
          locked.find((user) => user.id === actor.id),
          actor,
        );

        if (!isActive && target.id === actor.id)
          throw new UserSelfDeactivationException();

        const changed = target.isActive !== isActive;

        if (changed) await this.writeActivation(manager, id, isActive);

        const revokes = !isActive || changed;

        const closed = revokes
          ? await this.remoteSessionsService.closeLiveSessionsWithin(
              manager,
              { technicianId: id },
              new Date(),
            )
          : [];

        return {
          user: Object.assign(target, { isActive }),
          changed,
          revokes,
          closed,
        };
      },
    );

    if (!outcome.revokes) {
      this.logger.log(
        `User ${id} is already active; nothing to do (requested by admin ${actor.id})`,
      );

      return toAdministeredUser(outcome.user);
    }

    // Primero el aviso de cierre (aun llega a los dos extremos), despues la
    // barrera, que desconecta al tecnico. Sin `await` entre los dos ni desde
    // el commit.
    this.remoteSessionsService.announceSystemClosures(outcome.closed);

    const failures = this.identityRevocationService.revoke(
      RevocableIdentityKind.TECHNICIAN,
      id,
    );

    // Solo ids: nada de emails, tokens ni datos de las sesiones.
    this.logger.warn(
      `User ${id} ${this.describe(outcome, isActive)} by admin ${actor.id}: ` +
        `${outcome.closed.length} live remote session(s) closed by SYSTEM` +
        (outcome.closed.length > 0
          ? ` (${outcome.closed.map((session) => session.id).join(', ')})`
          : '') +
        `; realtime access revoked` +
        (failures > 0 ? ` with ${failures} failed step(s)` : ''),
    );

    if (failures > 0) throw new UserRevocationIncompleteException();

    return toAdministeredUser(outcome.user);
  }

  /**
   * Pone una contrasena nueva a cualquier cuenta: un tecnico, otro
   * administrador, el propio administrador o una cuenta inactiva. Solo lo llama
   * un `admin` (`@Auth`). No pide la contrasena anterior de la cuenta, pero si
   * la ACTUAL del administrador.
   *
   * 1. Sin transaccion ni locks: relee al administrador (activo, `admin`, misma
   *    generacion de token que la de la peticion) y comprueba `adminPassword`
   *    contra su hash. Si no coincide, `403 ADMIN_PASSWORD_INVALID` y nada mas:
   *    una contrasena equivocada no bloquea ninguna fila.
   * 2. Hashea la contrasena nueva con `hashPassword`, el mismo formato que el
   *    alta y que comprueba el login, todavia sin bloquear nada.
   * 3. Transaccion, con el lock de `update` (las dos filas, una sentencia, orden
   *    de id, `FOR NO KEY UPDATE`), asi que se serializa con desactivaciones y
   *    con otros cambios de contrasena de cualquiera de las dos cuentas:
   *    - la cuenta existe (`404`);
   *    - el administrador, releido con su fila bloqueada, SIGUE activo,
   *      `admin` y en la generacion de token de la peticion (`401`/`403`).
   *      Todo cambio de contrasena avanza la generacion en el mismo UPDATE
   *      (este y `reset:admin-password`), asi que esto prueba tambien que la
   *      contrasena comprobada en el paso 1 sigue siendo la suya hasta el
   *      commit;
   *    - escribe el hash y avanza la generacion de la cuenta: ningun token
   *      anterior vuelve a servir, ni para REST ni para un handshake, y
   *      `check-status` ya no puede renovarlos;
   *    - cierra con `endedBy: SYSTEM` sus sesiones vivas como tecnico (sesion
   *      CLOSED + solicitud COMPLETED), igual que la desactivacion: se
   *      autorizaron con la identidad que ahora se retira.
   * 4. Commit y, en el mismo tick: `remote-session:closed` a los dos extremos
   *    de cada sesion cerrada y la barrera de revocacion, que cierra todos sus
   *    sockets e invalida cualquier handshake u operacion en vuelo.
   * 5. `204` si el paso 4 termino entero; si no, `500` con
   *    `USER_REVOCATION_INCOMPLETE`. La contrasena ya esta cambiada y repetir
   *    la peticion (con la misma o con otra) vuelve a aplicar la revocacion.
   *
   * Un login concurrente que leyo el hash anterior antes del commit firma un
   * token de la generacion anterior: el primer uso de ese token ya es un `401`.
   *
   * Si el administrador cambia SU contrasena, su propio token tambien queda
   * invalidado: tiene que iniciar sesion de nuevo. Si cambia la de otra cuenta,
   * su generacion no cambia y su sesion sigue igual.
   *
   * No toca `email`, `fullName`, `roles` ni `isActive`.
   */
  async changePassword(
    id: string,
    { newPassword, adminPassword }: ChangeUserPasswordDto,
    actor: User,
  ): Promise<void> {
    await this.confirmAdminPassword(id, adminPassword, actor);

    const passwordHash = hashPassword(newPassword);

    const closed = await this.dataSource.transaction(
      async (manager): Promise<RemoteSession[]> => {
        const locked = await this.lockAccounts(manager, [id, actor.id]);

        if (!locked.some((user) => user.id === id))
          throw new NotFoundException(`User with id ${id} not found`);

        this.assertActorStillAdmin(
          locked.find((user) => user.id === actor.id),
          actor,
        );

        await this.writePassword(manager, id, passwordHash);

        return this.remoteSessionsService.closeLiveSessionsWithin(
          manager,
          { technicianId: id },
          new Date(),
        );
      },
    );

    // Mismo orden que `update`: el aviso de cierre aun llega a los dos
    // extremos, despues la barrera desconecta al tecnico. Sin `await`.
    this.remoteSessionsService.announceSystemClosures(closed);

    const failures = this.identityRevocationService.revoke(
      RevocableIdentityKind.TECHNICIAN,
      id,
    );

    // Quien, sobre que cuenta (la hora la pone el logger). Solo ids: nada de
    // emails, contrasenas, hashes ni tokens.
    this.logger.warn(
      `Password of user ${id} changed by admin ${actor.id}` +
        (id === actor.id ? ' (own account)' : '') +
        `: previous tokens invalidated, ` +
        `${closed.length} live remote session(s) closed by SYSTEM` +
        (closed.length > 0
          ? ` (${closed.map((session) => session.id).join(', ')})`
          : '') +
        `; realtime access revoked` +
        (failures > 0 ? ` with ${failures} failed step(s)` : ''),
    );

    if (failures > 0) throw new UserRevocationIncompleteException();
  }

  /**
   * Paso 1 de `changePassword`: el administrador sigue autorizado y
   * `adminPassword` es su contrasena actual.
   *
   * Lee el hash junto con la generacion del token, en la misma fila: si la
   * generacion es la de la peticion, ese hash es el vigente para ella. La
   * transaccion vuelve a comprobar la generacion con la fila bloqueada.
   *
   * `verifyPassword` es el del login: asincrono y con el mismo coste.
   */
  private async confirmAdminPassword(
    id: string,
    adminPassword: string,
    actor: User,
  ): Promise<void> {
    const current = await this.dataSource.getRepository(User).findOne({
      where: { id: actor.id },
      select: {
        id: true,
        fullName: true,
        isActive: true,
        roles: true,
        tokenVersion: true,
        password: true,
      },
    });

    this.assertActorStillAdmin(current, actor);

    if (await verifyPassword(adminPassword, current.password)) return;

    this.logger.warn(
      `Admin ${actor.id} failed the administrator password check to change the password of user ${id}; nothing was changed`,
    );

    throw new AdminPasswordInvalidException();
  }

  /**
   * Bloquea las cuentas indicadas con `FOR NO KEY UPDATE`, en una sola
   * sentencia y en orden de id.
   *
   * El orden fijo es lo que evita un interbloqueo entre dos administradores
   * que se desactivan el uno al otro a la vez: los dos piden las mismas dos
   * filas en el mismo orden, asi que uno espera al otro. Quien espera relee la
   * fila al obtener el lock y ve lo que confirmo el primero.
   *
   * `FOR NO KEY UPDATE` y no `FOR UPDATE`: no bloquea las claves foraneas que
   * apuntan a `users` (`FOR KEY SHARE`), asi que no frena altas de solicitudes
   * o sesiones de otras cuentas. Si choca con el `FOR SHARE` de
   * `POST /remote-sessions` sobre la misma cuenta, que es el punto de
   * serializacion buscado.
   */
  private lockAccounts(manager: EntityManager, ids: string[]): Promise<User[]> {
    return manager
      .createQueryBuilder(User, 'account')
      .where('account.id IN (:...ids)', { ids: [...new Set(ids)] })
      .orderBy('account.id', 'ASC')
      .setLock('for_no_key_update')
      .getMany();
  }

  /**
   * El administrador que hace el cambio, releido con su fila bloqueada.
   *
   * La estrategia JWT lo valido antes de esta transaccion; una desactivacion
   * suya confirmada entre tanto no puede dejarle desactivar a nadie. Mismas
   * respuestas que dan `@Auth()` y la creacion de sesiones.
   *
   * `changePassword` la usa ademas sin lock, antes de comprobar su contrasena:
   * ahi solo adelanta el rechazo. La que decide es la de la transaccion.
   */
  private assertActorStillAdmin(
    current: User | null | undefined,
    actor: User,
  ): asserts current is User {
    if (!current?.isActive)
      throw new UnauthorizedException('User is inactive, talk with an admin');

    if (current.tokenVersion !== actor.tokenVersion)
      throw new UnauthorizedException('Token not valid');

    if (!current.roles.includes(ValidRoles.admin))
      throw new ForbiddenException(
        `User ${current.fullName} needs one of these roles: [${ValidRoles.admin}]`,
      );
  }

  /**
   * `isActive` y una generacion de token nueva en el mismo UPDATE.
   *
   * `updated_at` con el reloj de PostgreSQL, el mismo que escribe `created_at`
   * por defecto.
   */
  private async writeActivation(
    manager: EntityManager,
    id: string,
    isActive: boolean,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(User)
      .set({
        isActive,
        tokenVersion: () => '"tokenVersion" + 1',
        updated_at: () => 'CURRENT_TIMESTAMP',
      })
      .where('id = :id', { id })
      .execute();
  }

  /**
   * El hash nuevo y una generacion de token nueva en el mismo UPDATE. Nada mas:
   * `email`, `fullName`, `roles` e `isActive` quedan como estaban.
   *
   * El hash solo viaja como parametro de esta sentencia. Si fallara, el error
   * de TypeORM lo llevaria dentro, y `SafeConsoleLogger` lo quita al imprimir.
   */
  private async writePassword(
    manager: EntityManager,
    id: string,
    passwordHash: string,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(User)
      .set({
        password: passwordHash,
        tokenVersion: () => '"tokenVersion" + 1',
        updated_at: () => 'CURRENT_TIMESTAMP',
      })
      .where('id = :id', { id })
      .execute();
  }

  private describe(outcome: UpdateOutcome, isActive: boolean): string {
    if (!outcome.changed) return 'was already inactive; deactivation repeated';

    return isActive ? 'reactivated' : 'deactivated';
  }
}
