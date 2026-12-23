import {
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { RemoteSession } from '../../remote-sessions/entities/remote-session.entity';
import { RemoteSessionsService } from '../../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../../revocation/identity-revocation.service';
import {
  CancelledSupportRequest,
  SupportRequestsService,
} from '../../support-requests/support-requests.service';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import { hashPassword } from '../password';
import {
  AccountRemoval,
  assertAccountsRemain,
  lockAdministratorSet,
} from './administrator-set';
import {
  AdministeredUserResponse,
  toAdministeredUser,
} from './administered-user';
import { ChangeUserPasswordDto } from './dto/change-user-password.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import {
  UserNotFoundException,
  UserRevocationIncompleteException,
  UserSelfDeactivationException,
  UserSelfDeletionException,
} from './user-administration.errors';

/**
 * Lo que queda en `password` al eliminar una cuenta. No es un hash bcrypt, asi
 * que ninguna contrasena coincide con el (`bcrypt.compare` responde `false`):
 * aunque algo volviera a leer la fila como una cuenta, no hay con que entrar.
 */
export const DELETED_ACCOUNT_PASSWORD = '!deleted';

/** Lo que la eliminacion deja decidido para despues del commit. */
type RemovalOutcome =
  | { alreadyDeleted: true }
  | {
      alreadyDeleted: false;
      closed: RemoteSession[];
      cancelled: CancelledSupportRequest[];
    };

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

    private readonly supportRequestsService: SupportRequestsService,
  ) {}

  /**
   * Cambia `isActive` de una cuenta. Solo lo llama un `admin` (`@Auth`).
   *
   * 1. Transaccion:
   *    - toma el lock del conjunto de administradores (`lockAdministratorSet`),
   *      el mismo que la eliminacion;
   *    - bloquea con `FOR NO KEY UPDATE`, en UNA sentencia y en orden de id, la
   *      fila de la cuenta y la del administrador que la cambia. Una cuenta
   *      eliminada es `404 USER_NOT_FOUND`, como una inexistente;
   *    - comprueba, con su fila bloqueada, que el administrador SIGUE activo,
   *      con la misma generacion de token y con rol `admin` (otra desactivacion
   *      simultanea pudo quitarselo);
   *    - si se desactiva: nadie se desactiva a si mismo (`409`), y desactivar
   *      a un administrador activo exige que quede otro
   *      (`409 LAST_ACTIVE_ADMIN`, defensivo);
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
        // Antes que ninguna fila: serializa con las demas desactivaciones y
        // eliminaciones (ver `lockAdministratorSet`).
        await lockAdministratorSet(manager);

        const locked = await this.lockAccounts(manager, [id, actor.id]);
        const target = this.liveTarget(locked, id);

        this.assertActorStillAdmin(
          locked.find((user) => user.id === actor.id),
          actor,
        );

        if (!isActive && target.id === actor.id)
          throw new UserSelfDeactivationException();

        const changed = target.isActive !== isActive;

        if (changed && !isActive)
          await assertAccountsRemain(
            manager,
            target,
            AccountRemoval.DEACTIVATION,
          );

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
   * un `admin` (`@Auth`): su token basta. No pide la contrasena anterior de la
   * cuenta ni la del administrador.
   *
   * 1. Hashea la contrasena nueva con `hashPassword`, el mismo formato que el
   *    alta y que comprueba el login, antes de bloquear nada.
   * 2. Transaccion, con el lock de `update` (las dos filas, una sentencia, orden
   *    de id, `FOR NO KEY UPDATE`), asi que se serializa con desactivaciones y
   *    con otros cambios de contrasena de cualquiera de las dos cuentas:
   *    - la cuenta existe (`404`);
   *    - el administrador, releido con su fila bloqueada, SIGUE activo,
   *      `admin` y en la generacion de token de la peticion (`401`/`403`):
   *      un administrador desactivado, sin rol o cuya contrasena cambio
   *      mientras tanto no completa la operacion;
   *    - escribe el hash y avanza la generacion de la cuenta: ningun token
   *      anterior vuelve a servir, ni para REST ni para un handshake, y
   *      `check-status` ya no puede renovarlos;
   *    - cierra con `endedBy: SYSTEM` sus sesiones vivas como tecnico (sesion
   *      CLOSED + solicitud COMPLETED), igual que la desactivacion: se
   *      autorizaron con la identidad que ahora se retira.
   * 3. Commit y, en el mismo tick: `remote-session:closed` a los dos extremos
   *    de cada sesion cerrada y la barrera de revocacion, que cierra todos sus
   *    sockets e invalida cualquier handshake u operacion en vuelo.
   * 4. `204` si el paso 3 termino entero; si no, `500` con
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
    { newPassword }: ChangeUserPasswordDto,
    actor: User,
  ): Promise<void> {
    const passwordHash = hashPassword(newPassword);

    const closed = await this.dataSource.transaction(
      async (manager): Promise<RemoteSession[]> => {
        const locked = await this.lockAccounts(manager, [id, actor.id]);

        this.liveTarget(locked, id);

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
   * Elimina una cuenta (`DELETE /auth/users/:id`). Solo lo llama un `admin`.
   *
   * Es un borrado LOGICO (`deletedAt`): las sesiones remotas y las solicitudes
   * que atendio siguen apuntando a la fila, con su nombre, asi que el historial
   * no pierde nada. Para todo lo demas la cuenta deja de existir.
   *
   * 1. Transaccion:
   *    - toma el lock del conjunto de administradores y despues bloquea, en una
   *      sentencia y en orden de id, la fila de la cuenta y la del
   *      administrador (el lock de la desactivacion y del cambio de
   *      contrasena);
   *    - la cuenta existe y no esta eliminada (`404 USER_NOT_FOUND`);
   *    - el administrador, releido con su fila bloqueada, SIGUE activo, `admin`
   *      y en la generacion de token de la peticion (`401`/`403`);
   *    - nadie se elimina a si mismo (`409 USER_SELF_DELETION`);
   *    - queda al menos un administrador activo y al menos una cuenta
   *      (`409 LAST_ACTIVE_ADMIN` / `LAST_USER`; defensivo, ver los codigos);
   *    - cierra con `endedBy: SYSTEM` sus sesiones vivas como tecnico (sesion
   *      CLOSED + solicitud COMPLETED), igual que la desactivacion;
   *    - cierra como `CANCELLED` las solicitudes `ASSIGNED`/`ACCEPTED` que tenia
   *      asignadas y aun sin sesion: nadie mas puede atenderlas, y la tablet
   *      queda libre para pedir asistencia de nuevo;
   *    - escribe `deletedAt`, `isActive = false`, una generacion de token nueva
   *      y una contrasena que no corresponde a ninguna.
   *    O se confirma todo o nada.
   * 2. Commit, y en el mismo tick: `remote-session:closed` a los dos extremos de
   *    cada sesion cerrada y la barrera de revocacion, que cierra sus sockets e
   *    invalida cualquier handshake u operacion en vuelo.
   * 3. `204`, o `500 USER_REVOCATION_INCOMPLETE` si algun efecto de la barrera
   *    fallo. La eliminacion ya esta confirmada: repetir el `DELETE` vuelve a
   *    aplicar la barrera y, cuando termina entera, responde `404`.
   */
  async remove(id: string, actor: User): Promise<void> {
    const outcome = await this.dataSource.transaction(
      async (manager): Promise<RemovalOutcome> => {
        await lockAdministratorSet(manager);

        const locked = await this.lockAccounts(manager, [id, actor.id]);
        const target = locked.find((user) => user.id === id);

        if (!target) throw new UserNotFoundException();

        this.assertActorStillAdmin(
          locked.find((user) => user.id === actor.id),
          actor,
        );

        if (target.deletedAt) return { alreadyDeleted: true };

        if (target.id === actor.id) throw new UserSelfDeletionException();

        await assertAccountsRemain(manager, target, AccountRemoval.DELETION);

        const now = new Date();

        const closed = await this.remoteSessionsService.closeLiveSessionsWithin(
          manager,
          { technicianId: id },
          now,
        );

        const cancelled = await this.supportRequestsService.cancelOpenWithin(
          manager,
          { technicianId: id },
          now,
        );

        await this.writeDeletion(manager, id, now);

        return { alreadyDeleted: false, closed, cancelled };
      },
    );

    if (outcome.alreadyDeleted) {
      // Ya no existe. Se vuelve a levantar la barrera por si la eliminacion
      // anterior respondio `USER_REVOCATION_INCOMPLETE`: es seguro repetirla.
      const failures = this.identityRevocationService.revoke(
        RevocableIdentityKind.TECHNICIAN,
        id,
      );

      this.logger.warn(
        `User ${id} was already deleted; realtime revocation repeated by admin ${actor.id}` +
          (failures > 0 ? ` with ${failures} failed step(s)` : ''),
      );

      if (failures > 0) throw new UserRevocationIncompleteException();

      throw new UserNotFoundException();
    }

    // Mismo orden que la desactivacion: el aviso de cierre aun llega a los dos
    // extremos, despues la barrera desconecta al tecnico. Sin `await`. Las
    // solicitudes canceladas eran suyas: no hay a quien mas avisar (la cola
    // `WAITING` no cambia, y la tablet no tiene evento para esto).
    this.remoteSessionsService.announceSystemClosures(outcome.closed);

    const failures = this.identityRevocationService.revoke(
      RevocableIdentityKind.TECHNICIAN,
      id,
    );

    // Quien, sobre que cuenta, que sesiones y que solicitudes. Solo ids: nada de
    // emails, nombres, contrasenas, hashes ni tokens.
    this.logger.warn(
      `User ${id} deleted by admin ${actor.id}: previous tokens invalidated, ` +
        `${outcome.closed.length} live remote session(s) closed by SYSTEM` +
        (outcome.closed.length > 0
          ? ` (${outcome.closed.map((session) => session.id).join(', ')})`
          : '') +
        `, ${outcome.cancelled.length} assigned support request(s) cancelled` +
        (outcome.cancelled.length > 0
          ? ` (${outcome.cancelled.map((request) => request.id).join(', ')})`
          : '') +
        `; realtime access revoked` +
        (failures > 0 ? ` with ${failures} failed step(s)` : ''),
    );

    if (failures > 0) throw new UserRevocationIncompleteException();
  }

  /**
   * La cuenta pedida, de entre las bloqueadas. Inexistente o eliminada: `404`
   * con `USER_NOT_FOUND`. Una cuenta eliminada no se reactiva ni recibe
   * contrasena.
   */
  private liveTarget(locked: User[], id: string): User {
    const target = locked.find((user) => user.id === id);

    if (!target || target.deletedAt) throw new UserNotFoundException();

    return target;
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
   */
  private assertActorStillAdmin(current: User | undefined, actor: User): void {
    // Una cuenta eliminada tambien esta inactiva (CHECK en PostgreSQL).
    if (!current?.isActive || current.deletedAt)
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

  /**
   * La eliminacion en un UPDATE: `deletedAt`, `isActive = false`, una generacion
   * de token nueva y `DELETED_ACCOUNT_PASSWORD`. `email`, `fullName` y `roles`
   * se conservan: el historial los sigue necesitando.
   *
   * `deletedAt` con el reloj de Node, como las marcas de las sesiones;
   * `updated_at` con el de PostgreSQL, como en las demas escrituras de la tabla.
   */
  private async writeDeletion(
    manager: EntityManager,
    id: string,
    deletedAt: Date,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(User)
      .set({
        deletedAt,
        isActive: false,
        password: DELETED_ACCOUNT_PASSWORD,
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
