-- remote_control_backend: alias editable del dispositivo.
--
-- Lleva el esquema anterior a este cambio al que esperan las entidades con
-- `PUT /device/alias` y `alias` en las lecturas de dispositivos.
--
--   devices.alias   el alias elegido en la tablet o por un admin; NULL = sin alias
--
-- Solo AGREGA una columna que admite NULL y sin valor por defecto: PostgreSQL no
-- reescribe la tabla ni recorre sus filas. `name` y todo lo demas quedan igual, y
-- cada dispositivo existente empieza sin alias.
--
-- Seguro con la version anterior en marcha: no conoce la columna, no la lee ni la
-- escribe. ALTER TABLE toma un lock ACCESS EXCLUSIVE sobre "devices" hasta el
-- COMMIT: lecturas y escrituras de esa tabla esperan unos milisegundos. Si otra
-- transaccion la esta usando, esta espera como mucho el lock_timeout de abajo (y
-- mientras tanto las que llegan detras tambien) y termina sin cambiar nada.
--
-- Como aplicarla: migrations/README.md (npm run db:migrate:production, con el
-- rol duenyo de las tablas, antes de desplegar la version que la necesita).
--
-- O todo o nada. Aplicarla dos veces falla y no cambia nada.
--
-- Vuelta atras: 20261228_device_alias.down.sql (borra los alias).

BEGIN;

-- Una espera larga por un lock tomado detendria las peticiones de la tabla.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "devices" ADD "alias" text;

COMMIT;
