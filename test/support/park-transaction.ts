import { randomInt } from 'crypto';
import { QueryRunner } from 'typeorm';
import { RevocationApp } from './revocation-app';

export interface ParkedTransactions {
  /** Suelta las transacciones detenidas. Idempotente. */
  release(): Promise<void>;
  /** Quita el trigger. Despues de `release`. */
  drop(): Promise<void>;
}

/**
 * Detiene en un trigger `BEFORE UPDATE OF <column> ON <table>` toda transaccion
 * que llegue alli, hasta `release()`. La transaccion detenida conserva los
 * locks que ya tomo.
 *
 * Sirve para reproducir carreras de forma DETERMINISTA con las operaciones
 * reales del backend: se prueba el orden exacto de los locks, no una
 * coincidencia de tiempos.
 */
export const parkTransactions = async (
  rc: RevocationApp,
  table:
    | 'devices'
    | 'device_credentials'
    | 'device_enrollments'
    | 'users'
    | 'remote_sessions'
    | 'device_application_inventories',
  column: string,
): Promise<ParkedTransactions> => {
  const key = randomInt(1, 2 ** 31 - 1);
  const name = `park_${table}_${randomInt(0, 1_000_000)}`;
  const fn = `"${rc.schema}"."${name}"`;

  const holder: QueryRunner = rc.dataSource.createQueryRunner();
  await holder.connect();
  await holder.query('SELECT pg_advisory_lock($1)', [key]);

  await rc.dataSource.query(`
    CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(${key});
      RETURN NEW;
    END $$`);
  await rc.dataSource.query(`
    CREATE TRIGGER "${name}"
      BEFORE UPDATE OF "${column}" ON "${rc.schema}"."${table}"
      FOR EACH ROW EXECUTE FUNCTION ${fn}()`);

  let released = false;

  return {
    release: async () => {
      if (released) return;
      released = true;
      await holder.query('SELECT pg_advisory_unlock($1)', [key]);
      await holder.release();
    },
    drop: async () => {
      await rc.dataSource.query(
        `DROP TRIGGER IF EXISTS "${name}" ON "${rc.schema}"."${table}"`,
      );
      await rc.dataSource.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    },
  };
};
