-- remote_control_backend: inventario de aplicaciones por dispositivo.
--
-- Lleva el esquema anterior a este cambio al que esperan las entidades con
-- `PUT /device/applications` y `GET /devices/:id/applications`.
--
--   device_application_inventories   el ultimo inventario aceptado de cada
--                                    dispositivo: una fila por dispositivo que
--                                    informo alguna vez (sin fila = nunca)
--   device_applications              los paquetes que consulto ese inventario,
--                                    con su resultado y su version
--
-- Solo CREA: dos tablas nuevas y vacias, y sus claves foraneas. No cambia ni
-- borra ninguna columna, indice, restriccion ni fila existente.
--
-- Seguro con la version anterior en marcha: no conoce estas tablas y no las
-- toca, y su comprobacion de arranque solo mira las columnas que le faltan. Al
-- crear la clave foranea hacia "devices", PostgreSQL toma un lock SHARE ROW
-- EXCLUSIVE sobre "devices" hasta el COMMIT: las escrituras en esa tabla (no las
-- lecturas, ni los SELECT ... FOR UPDATE) esperan unos milisegundos, como mucho
-- el lock_timeout de abajo.
--
-- Como aplicarla: migrations/README.md (npm run db:migrate:production, con el
-- rol duenyo de las tablas, antes de desplegar la version que la necesita).
--
-- O todo o nada: cualquier error deshace la transaccion entera. Aplicarla dos
-- veces falla en la primera sentencia y no cambia nada.
--
-- Vuelta atras: 20261223_device_application_inventory.down.sql (borra los
-- inventarios recibidos).

BEGIN;

-- Una espera larga por un lock tomado detendria las escrituras en "devices".
SET LOCAL lock_timeout = '5s';

CREATE TABLE "device_application_inventories" ("deviceId" uuid NOT NULL, "reportedAt" TIMESTAMP NOT NULL, CONSTRAINT "PK_device_application_inventories" PRIMARY KEY ("deviceId"));

CREATE TABLE "device_applications" ("deviceId" uuid NOT NULL, "packageId" text NOT NULL, "installed" boolean NOT NULL, "versionName" text, "versionCode" text, CONSTRAINT "CHK_device_applications_version_when_installed" CHECK ("installed" OR ("versionName" IS NULL AND "versionCode" IS NULL)), CONSTRAINT "PK_device_applications" PRIMARY KEY ("deviceId", "packageId"));

-- Las tablas nacen vacias: validar las claves foraneas no recorre ninguna fila.
ALTER TABLE "device_application_inventories" ADD CONSTRAINT "FK_device_application_inventories_device" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "device_applications" ADD CONSTRAINT "FK_device_applications_inventory" FOREIGN KEY ("deviceId") REFERENCES "device_application_inventories"("deviceId") ON DELETE CASCADE ON UPDATE NO ACTION;

COMMIT;
