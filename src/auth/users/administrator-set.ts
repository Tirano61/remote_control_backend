import { EntityManager } from 'typeorm';
import { User } from '../entities/user.entity';
import { ValidRoles } from '../interfaces/valid-roles';
import {
  LastActiveAdminException,
  LastUserException,
} from './user-administration.errors';

/**
 * Lock de transaccion (`pg_advisory_xact_lock`) del CONJUNTO de cuentas y de
 * administradores activos. 'RCAS' + 1, la misma convencion que los locks del
 * bootstrap (`RCAB`, `RCSB`).
 */
export const ADMINISTRATOR_SET_LOCK: readonly [number, number] = [
  0x52434153, 1,
];

/**
 * Serializa las operaciones que pueden quitar cuentas o administradores
 * activos: la desactivacion y la eliminacion de usuarios. Se libera sola al
 * terminar la transaccion.
 *
 * Va ANTES de bloquear ninguna fila de `users`, siempre: quien lo espera no
 * tiene nada bloqueado, asi que no puede formar un ciclo con el cambio de
 * contrasena ni con la creacion de sesiones, que bloquean filas de `users` sin
 * pedirlo.
 *
 * Sin el, dos operaciones simultaneas sobre administradores distintos podrian
 * contar cada una "queda otro" antes de que la otra confirme.
 */
export const lockAdministratorSet = async (
  manager: EntityManager,
): Promise<void> => {
  await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [
    ...ADMINISTRATOR_SET_LOCK,
  ]);
};

/** Cuentas no eliminadas que quedarian si `excluded` desapareciera. */
export interface RemainingAccounts {
  accounts: number;
  activeAdministrators: number;
}

/**
 * Cuenta, en PostgreSQL y con el lock de `lockAdministratorSet` ya tomado, las
 * cuentas no eliminadas distintas de `excludedId`, y cuantas de ellas son
 * administradores activos.
 */
export const countRemainingAccounts = async (
  manager: EntityManager,
  excludedId: string,
): Promise<RemainingAccounts> => {
  const row = await manager
    .createQueryBuilder(User, 'account')
    .select('CAST(COUNT(*) AS int)', 'accounts')
    .addSelect(
      'CAST(COUNT(*) FILTER (WHERE account.isActive AND :admin = ANY(account.roles)) AS int)',
      'activeAdministrators',
    )
    .where('account.deletedAt IS NULL')
    .andWhere('account.id <> :excludedId', { excludedId })
    .setParameter('admin', ValidRoles.admin)
    .getRawOne<RemainingAccounts>();

  return {
    accounts: Number(row?.accounts ?? 0),
    activeAdministrators: Number(row?.activeAdministrators ?? 0),
  };
};

/** Lo que dejara de ser la cuenta: inactiva, o eliminada. */
export enum AccountRemoval {
  DEACTIVATION = 'DEACTIVATION',
  DELETION = 'DELETION',
}

/**
 * Comprueba que, sin `target`, el sistema conserva al menos un administrador
 * activo y, si se elimina, al menos una cuenta.
 *
 * Llamar con el lock de `lockAdministratorSet` tomado y con la fila de
 * `target` bloqueada. Defensivo: con las reglas actuales ninguna de las dos
 * condiciones se alcanza por la API (ver `LAST_ACTIVE_ADMIN`).
 */
export const assertAccountsRemain = async (
  manager: EntityManager,
  target: Pick<User, 'id' | 'isActive' | 'roles'>,
  removal: AccountRemoval,
): Promise<void> => {
  const remaining = await countRemainingAccounts(manager, target.id);

  const isActiveAdministrator =
    target.isActive && target.roles.includes(ValidRoles.admin);

  if (isActiveAdministrator && remaining.activeAdministrators === 0)
    throw new LastActiveAdminException();

  if (removal === AccountRemoval.DELETION && remaining.accounts === 0)
    throw new LastUserException();
};
