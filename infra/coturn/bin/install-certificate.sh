#!/bin/sh
#
# Instala un certificado renovado y hace que coturn lo lea, sin reiniciarlo: las
# asistencias en curso no se cortan. Pensado para certbot, como root:
#
#   certbot renew --deploy-hook '/ruta/infra/coturn/bin/install-certificate.sh /ruta/coturn.env'
#
#   install-certificate.sh FICHERO_ENV [DIRECTORIO]
#
# DIRECTORIO (por defecto $RENEWED_LINEAGE, que pone certbot) contiene
# `fullchain.pem` y `privkey.pem`. Se copian porque los de certbot son enlaces a
# ficheros que solo lee root, y coturn no es root.

set -eu
umask 077

env_file=${1:?falta el fichero de variables}
source=${2:-${RENEWED_LINEAGE:-}}
here=$(cd "$(dirname "$0")/.." && pwd)
[ -n "$source" ] || { echo 'install-certificate: falta el directorio del certificado' >&2; exit 1; }

value() { sed -n "s/^$1=//p" "$env_file" | tail -n 1; }
target=$(value TURN_TLS_DIR)
owner="$(value COTURN_UID):$(value COTURN_GID)"

mkdir -p "$target"
staging=$(mktemp -d "$target/.new.XXXXXX")
trap 'rm -rf "$staging"' EXIT
for file in fullchain.pem privkey.pem; do cat "$source/$file" >"$staging/$file"; done

# Pareja, nombre y vigencia, ANTES de tocar el que esta en uso.
sh "$here/bin/render-config.sh" --env "$env_file" --tls-dir "$staging" --check

chmod 0400 "$staging"/*.pem
chown "$owner" "$target" "$staging"/*.pem
for file in fullchain.pem privkey.pem; do mv -f "$staging/$file" "$target/$file"; done

compose() { docker compose -f "$here/compose.yaml" --env-file "$env_file" "$@"; }
if [ -n "$(compose ps -q coturn)" ]; then
  # Desde DENTRO del contenedor. `docker kill -s`, con cualquier senal, lo marca
  # como detenido a mano y anula `restart: unless-stopped`: coturn no volveria tras
  # un fallo ni tras reiniciar el servidor.
  compose exec -T coturn sh -c 'kill -USR2 1'
fi
echo "install-certificate: instalado en $target"
