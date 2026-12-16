#!/bin/sh
#
# CA y certificado de usar y tirar para el laboratorio. La clave de la CA se borra
# al terminar: no puede firmar nada mas. No sirve para produccion.
#
#   make-certificate.sh DIRECTORIO NOMBRE_DNS

set -eu
umask 077

directory=$1
name=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$directory"
ec='ec -pkeyopt ec_paramgen_curve:prime256v1'

# shellcheck disable=SC2086
openssl req -x509 -newkey $ec -nodes -days 2 -subj '/CN=rc-coturn-lab throwaway CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
# shellcheck disable=SC2086
openssl req -newkey $ec -nodes -subj "/CN=$name" \
  -keyout "$work/privkey.pem" -out "$work/request.pem" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$name" >"$work/extensions"
openssl x509 -req -in "$work/request.pem" -CA "$work/ca.pem" -CAkey "$work/ca.key" \
  -CAcreateserial -days 2 -extfile "$work/extensions" -out "$work/server.pem" 2>/dev/null

cat "$work/server.pem" "$work/ca.pem" >"$work/fullchain.pem"
for file in ca.pem privkey.pem fullchain.pem; do mv -f "$work/$file" "$directory/$file"; done
