#!/bin/sh
#
# Pruebas de render-config.sh. No necesitan red, Docker ni privilegios; las ejecuta
# tambien `npm run test:coturn` dentro del contenedor.
#
#   sh bin/render-config.test.sh

set -u
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0
count=0

SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
HOST=turn.example.net
sh "$here/lab/make-certificate.sh" "$work/tls" "$HOST"
sh "$here/lab/make-certificate.sh" "$work/other" other.example.net
mkdir "$work/mixed" && cp "$work/tls/fullchain.pem" "$work/mixed" &&
  cp "$work/other/privkey.pem" "$work/mixed"

# Configuracion valida de produccion; cada prueba cambia lo suyo. 9.9.9.9 solo hace
# de "una direccion publica": no se contacta con ella.
run() { # [--opcion...] VAR=valor...
  options=
  while [ $# -gt 0 ]; do
    case $1 in --*) options="$options $1"; shift ;; *) break ;; esac
  done
  rm -rf "$work/out"
  # shellcheck disable=SC2086
  env -i PATH="$PATH" TURN_AUTH_SECRET=$SECRET TURN_REALM=$HOST \
    TURN_LISTENING_IP=9.9.9.9 TURN_TLS_DIR="$work/tls" \
    COTURN_UID="$(id -u | sed 's/^0$/4321/')" COTURN_GID="$(id -g | sed 's/^0$/4321/')" \
    "$@" sh "$here/bin/render-config.sh" --output "$work/out" $options >"$work/log" 2>&1
}

report() { # ok|no descripcion
  count=$((count + 1))
  if [ "$1" = ok ]; then echo "ok    $2"; else
    failures=$((failures + 1))
    echo "FALLO $2"
    sed 's/^/        /' "$work/log"
  fi
}

accepts() { # descripcion linea_esperada [args]
  description=$1 expected=$2
  shift 2
  if run "$@" && grep -qx -- "$expected" "$work/out/turnserver.conf"; then
    report ok "$description"
  else report no "$description"; fi
}

rejects() { # descripcion texto_del_error [args]
  description=$1 expected=$2
  shift 2
  if ! run "$@" && grep -q -- "$expected" "$work/log" && [ ! -e "$work/out/turnserver.conf" ]; then
    report ok "$description"
  else report no "$description"; fi
}

accepts 'IP publica directa' 'listening-ip=9.9.9.9' TURN_REALM=$HOST
if grep -q '^external-ip\|^allowed-peer-ip' "$work/out/turnserver.conf"; then
  report no 'IP publica directa: sin external-ip ni excepciones'
else report ok 'IP publica directa: sin external-ip ni excepciones'; fi
accepts 'detras de NAT' 'external-ip=9.9.9.9/10.0.0.5' \
  TURN_LISTENING_IP=10.0.0.5 TURN_EXTERNAL_IP=9.9.9.9
accepts 'sin TLS' 'no-tls' TURN_TLS_ENABLED=false TURN_TLS_DIR=
accepts 'TLS en 443' 'tls-listening-port=443' TURN_TLS_LISTENING_PORT=443
accepts 'dos secretos durante una rotacion' "static-auth-secret=x$SECRET" \
  TURN_AUTH_SECRET_PREVIOUS=x$SECRET
accepts 'secreto en base64' 'static-auth-secret=ab+/cdefghijklmnopqrstuvwxyz0123456789ABCDE=' \
  TURN_AUTH_SECRET=ab+/cdefghijklmnopqrstuvwxyz0123456789ABCDE=

run TURN_REALM=$HOST
case $(ls -l "$work/out/turnserver.conf") in
  -r--------*) report ok 'la configuracion solo la lee su dueno' ;;
  *) report no 'la configuracion solo la lee su dueno' ;;
esac
if grep -q "$SECRET" "$work/log"; then report no 'el secreto no se imprime'; else
  report ok 'el secreto no se imprime'
fi
if grep -q 'define listening_ports = { 3478, 5349 }' "$work/out/coturn-egress.nft" &&
  ! grep -q "$SECRET" "$work/out/coturn-egress.nft"; then
  report ok 'reglas de salida con los puertos del despliegue'
else report no 'reglas de salida con los puertos del despliegue'; fi

rejects 'sin secreto' 'TURN_AUTH_SECRET es obligatorio' TURN_AUTH_SECRET=
rejects 'secreto corto' 'al menos 32' TURN_AUTH_SECRET=corto
rejects 'secreto con # (empezaria un comentario)' 'hexadecimal o base64' \
  "TURN_AUTH_SECRET=#$SECRET"
rejects 'rotacion con el mismo secreto' 'ninguna rotacion' TURN_AUTH_SECRET_PREVIOUS=$SECRET
rejects 'realm que no es un nombre DNS' 'nombre DNS' TURN_REALM=localhost
rejects 'escuchar en 0.0.0.0' 'direccion concreta' TURN_LISTENING_IP=0.0.0.0
rejects 'IP mal escrita' 'IPv4' TURN_LISTENING_IP=9.9.9.256
for ip in 10.0.0.5 172.20.0.5 192.168.1.5 100.64.0.5 127.0.0.1 169.254.1.1 203.0.113.5; do
  rejects "anunciar $ip" 'no es una direccion publica' TURN_LISTENING_IP=$ip
done
rejects 'NAT con una externa privada' 'no es una direccion publica' \
  TURN_LISTENING_IP=10.0.0.5 TURN_EXTERNAL_IP=192.168.1.5
rejects 'excepciones del laboratorio en produccion' 'solo para el laboratorio' \
  LAB_ALLOWED_PEERS=10.0.0.0-10.255.255.255
rejects 'cuota por usuario ilimitada' 'TURN_USER_QUOTA' TURN_USER_QUOTA=0
rejects 'cuota total ilimitada' 'TURN_TOTAL_QUOTA' TURN_TOTAL_QUOTA=0
rejects 'ancho de banda ilimitado' 'TURN_MAX_BPS' TURN_MAX_BPS=0
rejects 'mas cuota que puertos' 'menos puertos' TURN_TOTAL_QUOTA=2000
rejects 'cuota por usuario mayor que la total' 'mayor que TURN_TOTAL_QUOTA' TURN_USER_QUOTA=401
rejects 'puerto dentro del rango del relay' 'dentro del rango' TURN_LISTENING_PORT=50000
rejects 'mismo puerto para TCP y TLS' 'mismo puerto' TURN_TLS_LISTENING_PORT=3478
rejects 'puerto que no es un numero' 'numero entero' TURN_LISTENING_PORT=3478x
rejects 'sin certificado (coturn arrancaria igual)' 'no se puede leer' TURN_TLS_DIR="$work/nada"
rejects 'clave de otro certificado' 'no son pareja' TURN_TLS_DIR="$work/mixed"
rejects 'certificado de otro nombre' "no es para $HOST" TURN_TLS_DIR="$work/other"
rejects 'sin usuario dedicado' 'COTURN_UID y COTURN_GID' COTURN_UID= COTURN_GID=
rejects 'contenedor como root' 'COTURN_UID' COTURN_UID=0

# Fichero de variables.
file() { # contenido, con permisos 600
  printf '%b' "$1" >"$work/env"
  chmod 600 "$work/env"
}
from_file() { # descripcion texto_esperado
  rm -rf "$work/out"
  env -i PATH="$PATH" sh "$here/bin/render-config.sh" --env "$work/env" --check >"$work/log" 2>&1
  if grep -q -- "$2" "$work/log"; then report ok "$1"; else report no "$1"; fi
}
good="TURN_AUTH_SECRET=$SECRET\nTURN_REALM=$HOST\nTURN_LISTENING_IP=9.9.9.9\nTURN_TLS_DIR=$work/tls\nCOTURN_UID=4321\nCOTURN_GID=4321\n"
file "# comentario\n\n$good"
from_file 'fichero valido' 'la configuracion es valida'
chmod 644 "$work/env"
from_file 'fichero que leen otros' 'chmod 600'
file "${good}TURN_LISTENNING_PORT=1\n"
from_file 'variable mal escrita' 'variable desconocida'
file "$(printf '%s' "$good" | sed 's/\\n/\\r\\n/g')"
from_file 'fichero con finales de linea de Windows' 'CRLF'
file "${good}TURN_USER_QUOTA=\"40\"\n"
from_file 'valor entre comillas' 'sin comillas'
file "${good}TURN_METRICS_PORT=\$(touch$work/ejecutado)\n"
from_file 'el fichero no se ejecuta' 'TURN_METRICS_PORT'
# El ejemplo del repositorio no debe servir tal cual.
cp "$here/coturn.env.example" "$work/env" && chmod 600 "$work/env"
from_file 'la plantilla sin rellenar' 'TURN_AUTH_SECRET es obligatorio'

echo "$count pruebas, $failures fallos"
[ "$failures" -eq 0 ]
