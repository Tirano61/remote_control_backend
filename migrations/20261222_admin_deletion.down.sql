-- remote_control_backend: vuelta atras de 20261222_admin_deletion.up.sql.
--
-- Deja el esquema exactamente como estaba antes: email unico en toda la tabla y
-- sin `deletedAt` ni sus CHECK.
--
-- SOLO si nadie elimino todavia ningun usuario ni dispositivo. Si hay alguno, no
-- hace nada y termina con error: quitar `deletedAt` los devolveria como cuentas y
-- dispositivos inactivos que un administrador podria volver a habilitar, y dos
-- cuentas con el mismo email (una eliminada y otra nueva) impedirian restaurar la
-- unicidad global. En ese caso no hay vuelta atras sin decidir antes, a mano, que
-- hacer con esas filas. Con la condicion cumplida, las columnas que se quitan solo
-- contienen NULL: no se pierde ningun dato.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261222_admin_deletion.down.sql
--
-- Antes, la version que la necesita tiene que estar ya retirada: con este
-- esquema no esta lista (le faltan columnas) y el despliegue vuelve a la anterior.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- Bloquea las dos tablas frente a escrituras mientras se comprueba y se revierte:
-- una eliminacion confirmada justo despues de la comprobacion se perderia.
LOCK TABLE "users", "devices" IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "users" WHERE "deletedAt" IS NOT NULL)
     OR EXISTS (SELECT 1 FROM "devices" WHERE "deletedAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'Not reverted: there are deleted users or devices. Reverting would bring them back as inactive accounts and devices. Nothing was changed.';
  END IF;
END $$;

ALTER TABLE "devices" DROP CONSTRAINT "CHK_devices_deleted_inactive";
ALTER TABLE "users" DROP CONSTRAINT "CHK_users_deleted_inactive";

ALTER TABLE "users" ADD CONSTRAINT "UQ_97672ac88f789774dd47f7c8be3" UNIQUE ("email");
DROP INDEX "IDX_users_email_live";

ALTER TABLE "devices" DROP COLUMN "deletedAt";
ALTER TABLE "users" DROP COLUMN "deletedAt";

COMMIT;
