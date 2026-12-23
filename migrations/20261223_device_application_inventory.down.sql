-- remote_control_backend: vuelta atras de 20261223_device_application_inventory.up.sql.
--
-- Deja el esquema exactamente como estaba antes: sin las dos tablas del
-- inventario de aplicaciones. Nada mas cambia.
--
-- BORRA LOS INVENTARIOS RECIBIDOS. No es informacion que se pierda para
-- siempre: cada tablet vuelve a enviar el suyo, completo, despues de su
-- siguiente login con una version que lo use. Por eso no se niega a correr con
-- datos, a diferencia de 20261222_admin_deletion.down.sql.
--
-- Para volver a la release anterior NO hace falta: esa release ignora estas
-- tablas. Solo sirve para quitar el esquema del inventario del todo.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261223_device_application_inventory.down.sql
--
-- Antes, la version que la necesita tiene que estar ya retirada: con este
-- esquema no esta lista (le faltan columnas) y el despliegue vuelve a la anterior.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- Primero la tabla que cuelga de la otra.
DROP TABLE "device_applications";
DROP TABLE "device_application_inventories";

COMMIT;
