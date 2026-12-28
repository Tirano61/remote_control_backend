-- remote_control_backend: vuelta atras de 20261228_device_alias.up.sql.
--
-- Deja el esquema exactamente como estaba antes: sin `devices.alias`. Nada mas
-- cambia.
--
-- BORRA LOS ALIAS, y no se recuperan solos: hay que volver a escribirlos en cada
-- tablet. Para conservarlos, antes:
--
--   SELECT "publicId", "alias" FROM "devices" WHERE "alias" IS NOT NULL;
--
-- Para volver a la release anterior NO hace falta: esa release ignora la columna
-- y los alias siguen ahi cuando vuelva la nueva. Solo sirve para quitar la
-- funcion del todo.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261228_device_alias.down.sql
--
-- Antes, la version que la necesita tiene que estar ya retirada: con este
-- esquema no esta lista (le falta la columna) y el despliegue vuelve a la anterior.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "devices" DROP COLUMN "alias";

COMMIT;
