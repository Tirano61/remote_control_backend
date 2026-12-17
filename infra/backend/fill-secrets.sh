#!/bin/bash
#
# Rellena los secretos JWT del backend que esten VACIOS en su fichero de variables, con
# valores aleatorios nuevos (openssl rand -hex 32). Como root, en el VPS:
#
#   bash infra/backend/fill-secrets.sh [/etc/teamviewer-propio/backend.env]
#
# * Nunca imprime un secreto, y nunca lo pasa como argumento a otro programa: queda en
#   una variable de esta shell y lo escribe `printf`, que es interno de bash. Asi no
#   aparece en pantalla, en el historial ni en la lista de procesos.
# * Un secreto que ya tiene valor NO se cambia: cambiarlo cierra la sesion de todos
#   los tecnicos (JWT_SECRET_KEY) o hace que todas las tablets vuelvan a iniciar sesion
#   (DEVICE_JWT_SECRET). Para rotarlo, vaciarlo a mano y volver a ejecutarlo.
# * No toca ninguna otra linea. El fichero nuevo sustituye al anterior de una vez, con
#   permisos 0600.
#
# TURN_AUTH_SECRET no: es el mismo valor en coturn.env, y se genera una sola vez para
# los dos (docs/COTURN_OPERATIONS.md). Guia: docs/PRODUCTION_ENVIRONMENT.md.

set -euo pipefail
umask 077

readonly NAMES='JWT_SECRET_KEY DEVICE_JWT_SECRET'
file=${1:-/etc/teamviewer-propio/backend.env}

die() { echo "fill-secrets: $*" >&2; exit 1; }

[ -L "$file" ] && die "$file es un enlace simbolico: dar la ruta del fichero"
[ -f "$file" ] || die "$file no existe (lo crea infra/backend/setup-vps.sh)"
# -U: sin el, el grep de Git for Windows quita el CR antes de buscarlo.
grep -qU $'\r' "$file" && die "$file tiene fin de linea CRLF: guardarlo con LF"
command -v openssl >/dev/null || die 'falta openssl'

declare -A secrets=()
for name in $NAMES; do
  count=$(grep -c "^$name=" "$file" || :)
  if [ "$count" -gt 1 ]; then
    die "$name aparece $count veces: dejar una sola linea"
  elif [ "$count" = 1 ] && ! grep -qx "$name=" "$file"; then
    echo "$name ya tiene valor: no se cambia"
  else
    value=$(openssl rand -hex 32)
    [[ $value =~ ^[0-9a-f]{64}$ ]] || die 'openssl no devolvio 64 caracteres hexadecimales'
    secrets[$name]=$value
  fi
done
unset value

if [ "${#secrets[@]}" = 0 ]; then
  echo 'Nada que rellenar.'
  exit 0
fi

if [ -n "${secrets[JWT_SECRET_KEY]:-}" ] && [ "${secrets[JWT_SECRET_KEY]}" = "${secrets[DEVICE_JWT_SECRET]:-}" ]; then
  die 'los dos secretos generados coinciden: no se escribe nada'
fi

tmp=$(mktemp "$(dirname "$file")/.backend.env.XXXXXX")
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [ -n "$line" ]; do
  name=${line%%=*}
  if [ -n "$name" ] && [ "$line" = "$name=" ] && [ -n "${secrets[$name]:-}" ]; then
    printf '%s=%s\n' "$name" "${secrets[$name]}"
  else
    printf '%s\n' "$line"
  fi
done <"$file" >"$tmp"

# Los que no tenian linea, al final.
for name in $NAMES; do
  if [ -n "${secrets[$name]:-}" ] && ! grep -q "^$name=" "$file"; then
    printf '%s=%s\n' "$name" "${secrets[$name]}" >>"$tmp"
  fi
done

# Cada secreto generado esta escrito, una vez, antes de sustituir nada.
for name in $NAMES; do
  if [ -n "${secrets[$name]:-}" ] && [ "$(grep -cxU "$name=[0-9a-f]\{64\}" "$tmp")" != 1 ]; then
    die "no se pudo escribir $name: el fichero queda como estaba"
  fi
done

chmod 0600 "$tmp"
mv -f "$tmp" "$file"
trap - EXIT

for name in $NAMES; do
  [ -n "${secrets[$name]:-}" ] && echo "$name: generado, 64 caracteres hexadecimales (no se muestra)"
done
unset secrets
echo "Siguiente: comprobar el fichero antes de reiniciar (docs/PRODUCTION_ENVIRONMENT.md)."
