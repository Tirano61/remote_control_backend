-- remote_control_backend: eliminacion administrativa de usuarios y dispositivos.
--
-- Lleva el esquema de `main` anterior a este cambio al que esperan las entidades
-- con `DELETE /auth/users/:id` y `DELETE /devices/:id` (borrado logico).
--
--   users.deletedAt, devices.deletedAt   NULL = no eliminado. No se borra ninguna fila.
--   IDX_users_email_live                 el email es unico entre las cuentas NO eliminadas
--                                        (sustituye a la unicidad global del email)
--   CHK_*_deleted_inactive               un eliminado nunca esta activo
--
-- Seguro con la version anterior en marcha: solo agrega columnas que admiten NULL,
-- y la unicidad del email no se interrumpe (indice nuevo antes de quitar la
-- restriccion vieja, en la misma transaccion). La version anterior ignora las
-- columnas nuevas y sigue viendo `23505` en un email repetido.
--
-- Como aplicarla: docs/GITHUB_ACTIONS_DEPLOYMENT.md, "Migrations" (copia de la
-- base, ensayo en una rama de Neon, schema:diff a 0, despues produccion). Con el
-- rol duenyo de las tablas y antes de desplegar la version que la necesita:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261222_admin_deletion.up.sql
--
-- O todo o nada: cualquier error deshace la transaccion entera. Aplicarla dos
-- veces falla en la primera sentencia y no cambia nada.
--
-- Vuelta atras: 20261222_admin_deletion.down.sql (se niega si ya hay eliminados).

BEGIN;

-- Una espera larga por un lock tomado detendria las peticiones de la tabla.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "users" ADD "deletedAt" TIMESTAMP;
ALTER TABLE "devices" ADD "deletedAt" TIMESTAMP;

-- Primero la unicidad nueva, despues se quita la vieja: nunca hay un momento sin
-- ninguna. La tabla de usuarios es pequenya: sin CONCURRENTLY, dentro de la
-- transaccion.
CREATE UNIQUE INDEX "IDX_users_email_live" ON "users" ("email") WHERE "deletedAt" IS NULL;
ALTER TABLE "users" DROP CONSTRAINT "UQ_97672ac88f789774dd47f7c8be3";

ALTER TABLE "users" ADD CONSTRAINT "CHK_users_deleted_inactive" CHECK ("deletedAt" IS NULL OR NOT "isActive");
ALTER TABLE "devices" ADD CONSTRAINT "CHK_devices_deleted_inactive" CHECK ("deletedAt" IS NULL OR NOT "isActive");

COMMIT;
