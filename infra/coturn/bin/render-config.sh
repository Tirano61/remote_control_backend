#!/bin/sh
#
# Genera `turnserver.conf` a partir de la plantilla, la politica de destinos y las
# variables del despliegue, y se niega a hacerlo si algo no es seguro o no puede
# funcionar. coturn no valida nada de esto: con un certificado que falta o un
# secreto vacio arranca igual y solo escribe un WARNING.
#
#   bin/render-config.sh --env coturn.env            escribe generated/
#   bin/render-config.sh --env coturn.env --check    solo valida
#
#   --env FILE     variables (coturn.env.example). Sin el: las del entorno
#   --output DIR   directorio de salida (por defecto, generated/ junto a bin/)
#   --tls-dir DIR  comprueba el certificado de otro directorio que TURN_TLS_DIR
#   --check        no escribe nada
#   --lab          permite direcciones no publicas y LAB_ALLOWED_PEERS. NUNCA en
#                  un servidor accesible desde Internet
#
# No imprime ningun secreto, ni lo pasa como argumento de otro programa.

set -eu
umask 077
LC_ALL=C
export LC_ALL

here=$(cd "$(dirname "$0")/.." && pwd)
env_file=
output="$here/generated"
tls_dir=
check_only=false
lab=false

die() {
  printf 'render-config: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case $1 in
    --env) env_file=${2:?falta el fichero de --env}; shift 2 ;;
    --output) output=${2:?falta el directorio de --output}; shift 2 ;;
    --tls-dir) tls_dir=${2:?falta el directorio de --tls-dir}; shift 2 ;;
    --check) check_only=true; shift ;;
    --lab) lab=true; shift ;;
    *) die "opcion desconocida: $1" ;;
  esac
done

# --- Variables ---------------------------------------------------------------

names='TURN_AUTH_SECRET TURN_AUTH_SECRET_PREVIOUS TURN_REALM TURN_LISTENING_IP
TURN_RELAY_IP TURN_EXTERNAL_IP TURN_LISTENING_PORT TURN_TLS_ENABLED
TURN_TLS_LISTENING_PORT TURN_TLS_DIR TURN_RELAY_MIN_PORT TURN_RELAY_MAX_PORT
TURN_USER_QUOTA TURN_TOTAL_QUOTA TURN_MAX_BPS TURN_METRICS_PORT COTURN_UID
COTURN_GID COTURN_CPUS COTURN_MEMORY'

known() {
  for name in $names; do
    [ "$name" = "$1" ] && return 0
  done
  return 1
}

if [ -n "$env_file" ]; then
  [ -r "$env_file" ] || die "no se puede leer $env_file"

  # Lleva el secreto: nadie mas que su dueno.
  case $(ls -ldL "$env_file") in
    -???------*) ;;
    *) die "$env_file lo pueden leer otros usuarios: chmod 600" ;;
  esac

  for name in $names; do unset "$name"; done

  # No se hace `source`: un fichero de variables no tiene por que ejecutar nada.
  number=0
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    case $line in
      '' | '#'*) continue ;;
      *=*) ;;
      *) die "$env_file, linea $number: no es NOMBRE=valor" ;;
    esac
    name=${line%%=*}
    value=${line#*=}
    known "$name" || die "$env_file, linea $number: variable desconocida"
    case $value in
      *[!!-~]*) die "$name: solo caracteres ASCII imprimibles, sin espacios (ni CRLF)" ;;
      \"* | \'*) die "$name: el valor va sin comillas" ;;
    esac
    eval "$name=\$value"
  done <"$env_file"
fi

: "${TURN_AUTH_SECRET:=}" "${TURN_AUTH_SECRET_PREVIOUS:=}" "${TURN_REALM:=}"
: "${TURN_LISTENING_IP:=}" "${TURN_EXTERNAL_IP:=}" "${LAB_ALLOWED_PEERS:=}"
: "${TURN_RELAY_IP:=$TURN_LISTENING_IP}"
: "${TURN_LISTENING_PORT:=3478}" "${TURN_TLS_ENABLED:=true}"
: "${TURN_TLS_LISTENING_PORT:=5349}" "${TURN_TLS_DIR:=}"
: "${TURN_RELAY_MIN_PORT:=49152}" "${TURN_RELAY_MAX_PORT:=50175}"
: "${TURN_USER_QUOTA:=40}" "${TURN_TOTAL_QUOTA:=400}" "${TURN_MAX_BPS:=1500000}"
: "${TURN_METRICS_PORT:=9641}" "${COTURN_UID:=}" "${COTURN_GID:=}"

# --- Validacion --------------------------------------------------------------

value_of() { eval "printf '%s' \"\${$1}\""; }

integer() { # NOMBRE MIN MAX
  case $(value_of "$1") in
    '' | 0?* | *[!0-9]* | ?????????*) die "$1 debe ser un numero entero entre $2 y $3" ;;
  esac
  if [ "$(value_of "$1")" -lt "$2" ] || [ "$(value_of "$1")" -gt "$3" ]; then
    die "$1 debe ser un numero entero entre $2 y $3"
  fi
}

is_ipv4() {
  case $1 in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086
  set -- $1
  IFS=$old_ifs
  [ $# -eq 4 ] || return 1
  for octet in "$@"; do
    case $octet in 0?* | ????*) return 1 ;; esac
    [ "$octet" -le 255 ] || return 1
  done
}

# Mismos rangos que peer-policy.conf.
is_public_ipv4() {
  case $1 in
    0.* | 10.* | 127.* | 169.254.* | 192.168.* | 192.0.0.* | 192.0.2.*) return 1 ;;
    192.88.99.* | 198.18.* | 198.19.* | 198.51.100.* | 203.0.113.*) return 1 ;;
    172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) return 1 ;;
    100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) return 1 ;;
    22[4-9].* | 23[0-9].* | 24[0-9].* | 25[0-5].*) return 1 ;;
  esac
}

check_secret() { # NOMBRE
  secret=$(value_of "$1")
  # Mas estricto que el backend, que admite cualquier ASCII imprimible: `#`,
  # comillas o `\` tienen significado en un fichero de configuracion.
  case $secret in
    *[!A-Za-z0-9+/=_-]*) die "$1 solo admite hexadecimal o base64 (openssl rand -hex 32)" ;;
  esac
  [ ${#secret} -ge 32 ] || die "$1 debe tener al menos 32 caracteres (openssl rand -hex 32)"
}

[ -n "$TURN_AUTH_SECRET" ] || die 'TURN_AUTH_SECRET es obligatorio: el mismo valor que en el backend'
check_secret TURN_AUTH_SECRET
if [ -n "$TURN_AUTH_SECRET_PREVIOUS" ]; then
  check_secret TURN_AUTH_SECRET_PREVIOUS
  [ "$TURN_AUTH_SECRET" != "$TURN_AUTH_SECRET_PREVIOUS" ] ||
    die 'TURN_AUTH_SECRET_PREVIOUS es igual a TURN_AUTH_SECRET: no hay ninguna rotacion en curso'
fi

case $TURN_REALM in
  '' | *[!A-Za-z0-9.-]* | .* | *. | -* | *..*) die 'TURN_REALM debe ser el nombre DNS del servidor' ;;
  *.*) ;;
  *) die 'TURN_REALM debe ser el nombre DNS completo del servidor' ;;
esac

is_ipv4 "$TURN_LISTENING_IP" || die 'TURN_LISTENING_IP debe ser la IPv4 de una interfaz del servidor'
[ "$TURN_LISTENING_IP" != 0.0.0.0 ] || die 'TURN_LISTENING_IP debe ser una direccion concreta, no 0.0.0.0'
is_ipv4 "$TURN_RELAY_IP" || die 'TURN_RELAY_IP no es una IPv4'
[ "$TURN_RELAY_IP" != 0.0.0.0 ] || die 'TURN_RELAY_IP debe ser una direccion concreta, no 0.0.0.0'

if [ -n "$TURN_EXTERNAL_IP" ]; then
  is_ipv4 "$TURN_EXTERNAL_IP" || die 'TURN_EXTERNAL_IP no es una IPv4'
  [ "$TURN_EXTERNAL_IP" != "$TURN_RELAY_IP" ] ||
    die 'TURN_EXTERNAL_IP es la propia direccion del servidor: sin NAT, se deja vacia'
  announced=TURN_EXTERNAL_IP
elif [ "$TURN_RELAY_IP" != "$TURN_LISTENING_IP" ]; then
  announced=TURN_RELAY_IP
else
  announced=TURN_LISTENING_IP
fi

# La direccion anunciada es la de los candidatos `relay`: una privada no le sirve
# a nadie fuera de esa red.
if [ "$lab" = false ]; then
  is_public_ipv4 "$(value_of "$announced")" ||
    die "$announced no es una direccion publica: detras de NAT hace falta TURN_EXTERNAL_IP"
  [ -z "$LAB_ALLOWED_PEERS" ] || die 'LAB_ALLOWED_PEERS es solo para el laboratorio (--lab)'
fi

integer TURN_LISTENING_PORT 1 65535
integer TURN_RELAY_MIN_PORT 1024 65535
integer TURN_RELAY_MAX_PORT 1024 65535
integer TURN_METRICS_PORT 1024 65535
integer TURN_USER_QUOTA 1 100000
integer TURN_TOTAL_QUOTA 1 64000
# Por debajo, el propio video de una tablet (picos medidos de 6 Mbit/s = 750000
# bytes/s) se recortaria siempre.
integer TURN_MAX_BPS 100000 99999999

[ "$TURN_RELAY_MIN_PORT" -le "$TURN_RELAY_MAX_PORT" ] ||
  die 'TURN_RELAY_MIN_PORT es mayor que TURN_RELAY_MAX_PORT'
[ $((TURN_RELAY_MAX_PORT - TURN_RELAY_MIN_PORT + 1)) -ge "$TURN_TOTAL_QUOTA" ] ||
  die 'hay menos puertos de relay que TURN_TOTAL_QUOTA: cada asignacion ocupa uno'
[ "$TURN_USER_QUOTA" -le "$TURN_TOTAL_QUOTA" ] ||
  die 'TURN_USER_QUOTA es mayor que TURN_TOTAL_QUOTA'

case $TURN_TLS_ENABLED in
  true) integer TURN_TLS_LISTENING_PORT 1 65535 ;;
  false) ;;
  *) die 'TURN_TLS_ENABLED debe ser "true" o "false"' ;;
esac

ports="TURN_LISTENING_PORT TURN_METRICS_PORT"
[ "$TURN_TLS_ENABLED" = false ] || ports="$ports TURN_TLS_LISTENING_PORT"
for name in $ports; do
  port=$(value_of "$name")
  if [ "$port" -ge "$TURN_RELAY_MIN_PORT" ] && [ "$port" -le "$TURN_RELAY_MAX_PORT" ]; then
    die "$name cae dentro del rango de puertos del relay"
  fi
  for other in $ports; do
    [ "$other" = "$name" ] || [ "$(value_of "$other")" != "$port" ] ||
      die "$name y $other son el mismo puerto"
  done
done

[ -z "$tls_dir" ] || TURN_TLS_DIR=$tls_dir
if [ "$TURN_TLS_ENABLED" = true ]; then
  [ -n "$TURN_TLS_DIR" ] || die 'TURN_TLS_DIR es obligatorio con TURN_TLS_ENABLED=true'
  cert="$TURN_TLS_DIR/fullchain.pem"
  key="$TURN_TLS_DIR/privkey.pem"
  [ -r "$cert" ] || die "no se puede leer $cert"
  [ -r "$key" ] || die "no se puede leer $key"
  command -v openssl >/dev/null || die 'hace falta openssl para comprobar el certificado'

  cert_public=$(openssl x509 -in "$cert" -noout -pubkey 2>/dev/null) ||
    die "$cert no es un certificado PEM"
  # `-passin pass:` evita que una clave cifrada se quede esperando al terminal.
  key_public=$(openssl pkey -in "$key" -passin pass: -pubout 2>/dev/null) ||
    die "$key no es una clave PEM sin cifrar"
  [ "$cert_public" = "$key_public" ] || die 'el certificado y la clave no son pareja'
  openssl x509 -in "$cert" -noout -checkend 86400 >/dev/null ||
    die 'el certificado esta vencido o vence en menos de un dia'
  case $(openssl x509 -in "$cert" -noout -checkhost "$TURN_REALM") in
    *'does match'*) ;;
    *) die "el certificado no es para $TURN_REALM" ;;
  esac
fi

if [ -n "$COTURN_UID$COTURN_GID" ]; then
  integer COTURN_UID 1 65533
  integer COTURN_GID 1 65533
elif [ "$lab" = false ]; then
  die 'COTURN_UID y COTURN_GID son obligatorios: un usuario de sistema dedicado'
fi

if [ "$check_only" = true ]; then
  echo 'render-config: la configuracion es valida'
  exit 0
fi

# --- Escritura ---------------------------------------------------------------

directives() { # fichero: sin comentarios ni lineas vacias
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in '' | '#'*) ;; *) printf '%s\n' "$line" ;; esac
  done <"$1"
}

render() {
  echo '# GENERADO por bin/render-config.sh. Contiene el secreto: no editar ni copiar.'
  [ "$lab" = false ] || echo '# LABORATORIO: con excepciones que no pueden estar en produccion.'

  directives "$here/turnserver.conf.template" | while IFS= read -r line; do
    case $line in
      '@EXTERNAL_IP@')
        # Con `/privada`, coturn permite solo el esa direccion como destino aunque
        # la politica la deniegue: es lo que deja hablar a dos relays del mismo
        # servidor, y tambien a un relay con los demas servicios UDP de esa
        # direccion. De eso se ocupa firewall/coturn-egress.nft.
        [ -z "$TURN_EXTERNAL_IP" ] || echo "external-ip=$TURN_EXTERNAL_IP/$TURN_RELAY_IP"
        ;;
      '@AUTH_SECRETS@')
        printf 'static-auth-secret=%s\n' "$TURN_AUTH_SECRET"
        [ -z "$TURN_AUTH_SECRET_PREVIOUS" ] ||
          printf 'static-auth-secret=%s\n' "$TURN_AUTH_SECRET_PREVIOUS"
        ;;
      '@TLS@')
        if [ "$TURN_TLS_ENABLED" = true ]; then
          echo "tls-listening-port=$TURN_TLS_LISTENING_PORT"
          echo 'cert=/etc/coturn/tls/fullchain.pem'
          echo 'pkey=/etc/coturn/tls/privkey.pem'
        else
          echo 'no-tls'
        fi
        ;;
      '@PEER_POLICY@')
        directives "$here/peer-policy.conf"
        [ -z "$LAB_ALLOWED_PEERS" ] || echo "allowed-peer-ip=$LAB_ALLOWED_PEERS"
        ;;
      *=@*@)
        name=${line#*=@}
        printf '%s=%s\n' "${line%%=*}" "$(value_of "${name%@}")"
        ;;
      *) printf '%s\n' "$line" ;;
    esac
  done
}

firewall() {
  ports=$TURN_LISTENING_PORT
  [ "$TURN_TLS_ENABLED" = false ] || ports="$ports, $TURN_TLS_LISTENING_PORT"
  echo '# GENERADO por bin/render-config.sh desde firewall/coturn-egress.nft.'
  echo "define coturn_uid = $COTURN_UID"
  echo "define listening_ports = { $ports }"
  echo "define relay_ports = $TURN_RELAY_MIN_PORT-$TURN_RELAY_MAX_PORT"
  echo "define metrics_port = $TURN_METRICS_PORT"
  cat "$here/firewall/coturn-egress.nft"
}

mkdir -p "$output"
temporary="$output/.render.$$"
trap 'rm -f "$temporary"' EXIT

render >"$temporary"
if grep -q '@' "$temporary"; then die 'la plantilla tiene una marca sin sustituir'; fi
chmod 0400 "$temporary"
if [ -n "$COTURN_UID" ] && [ "$(id -u)" != "$COTURN_UID" ]; then
  chown "$COTURN_UID:$COTURN_GID" "$temporary" "$output" ||
    die 'no se pudo entregar la configuracion a COTURN_UID: ejecutar como root'
fi
# Se monta el DIRECTORIO en el contenedor: con un fichero suelto, este `mv` no lo
# veria el contenedor hasta recrearlo.
mv -f "$temporary" "$output/turnserver.conf"
echo "render-config: escrito $output/turnserver.conf"

if [ -n "$COTURN_UID" ]; then
  firewall >"$temporary"
  mv -f "$temporary" "$output/coturn-egress.nft"
  echo "render-config: escrito $output/coturn-egress.nft"
fi
