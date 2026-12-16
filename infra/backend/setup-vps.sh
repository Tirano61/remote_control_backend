#!/bin/bash
#
# Prepara el servidor para recibir despliegues. Como root, en Ubuntu 24.04. Se puede
# repetir: tambien sirve para actualizar el servicio, el comando de despliegue o la
# clave.
#
#   infra/backend/setup-vps.sh CLAVE_PUBLICA
#
# CLAVE_PUBLICA es la de GitHub Actions -> servidor (.pub), exclusiva para esto.
#
# Crea dos usuarios (`deploy` y `rc-backend`), los directorios, el servicio, la regla
# de sudo y, si no existe, el fichero de variables SIN rellenar. NO arranca nada y NO
# toca Nginx, coturn, Docker, el cortafuegos, el DNS ni la configuracion de SSH.

set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 022

readonly HERE=$(cd "$(dirname "$0")" && pwd)
readonly DEPLOY_USER=deploy
readonly DEPLOY_HOME=/var/lib/rc-backend-deploy
readonly SERVICE_USER=rc-backend
readonly SERVICE=remote-control-backend.service
readonly BASE=/opt/teamviewer-propio/backend
readonly CONFIG=/etc/teamviewer-propio
readonly COMMAND=/usr/local/sbin/rc-backend-deploy
readonly NODE_MAJOR=24

die() { echo "setup-vps: $*" >&2; exit 1; }
warn() { echo "AVISO: $*" >&2; }

# --- Comprobaciones, antes de cambiar nada -----------------------------------

[ "$(id -u)" = 0 ] || die 'hay que ejecutarlo como root'
key_file=${1:?falta el fichero de la clave publica de GitHub Actions}

for tool in node curl tar sha256sum flock logger runuser sudo visudo ssh-keygen systemctl; do
  command -v "$tool" >/dev/null || die "falta $tool"
done

# Desde un usuario sin privilegios: un Node instalado con nvm en /root funciona para
# root y no para el servicio.
node_version=$(runuser -u nobody -- env -i PATH="$PATH" node --version 2>/dev/null) ||
  die 'node no es ejecutable por un usuario normal (instalado con nvm en /root?)'
[[ $node_version == v$NODE_MAJOR.* ]] || die "hace falta Node $NODE_MAJOR y hay $node_version"

grep -q 'PRIVATE KEY' "$key_file" && die "$key_file es la clave PRIVADA; hace falta la .pub"
[ "$(grep -c . "$key_file")" = 1 ] && ssh-keygen -lf "$key_file" >/dev/null ||
  die "$key_file no contiene exactamente una clave publica"

if id "$DEPLOY_USER" >/dev/null 2>&1; then
  [ "$(getent passwd "$DEPLOY_USER" | cut -d: -f6)" = "$DEPLOY_HOME" ] ||
    die "ya existe un usuario $DEPLOY_USER que no creo este script: no se toca"
fi

visudo -cqf "$HERE/sudoers/remote-control-backend-deploy" || die 'la regla de sudo no es valida'

# --- Usuarios ----------------------------------------------------------------

# Ejecuta el backend. Sin shell, sin directorio personal, sin nada en propiedad.
id "$SERVICE_USER" >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin "$SERVICE_USER"

# Recibe los despliegues. sshd ejecuta `command=` con la shell del usuario, asi que
# necesita una real; lo que no tiene es forma de elegir que ejecutar. `*`: ninguna
# contrasena sirve.
id "$DEPLOY_USER" >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --home-dir "$DEPLOY_HOME" \
    --shell /bin/sh --password '*' "$DEPLOY_USER"

# Su directorio y su authorized_keys son de root: no puede ampliar sus permisos.
install -d -o root -g root -m 0755 "$DEPLOY_HOME" "$DEPLOY_HOME/.ssh"
authorized=$(mktemp)
printf 'restrict,command="%s" %s\n' "$COMMAND" "$(tr -d '\r\n' <"$key_file")" >"$authorized"
install -o root -g root -m 0644 "$authorized" "$DEPLOY_HOME/.ssh/authorized_keys"
rm -f "$authorized"

# --- Directorios -------------------------------------------------------------

install -d -o root -g root -m 0755 /opt/teamviewer-propio
# El servicio lee por su grupo; el resto de usuarios no entra.
install -d -o "$DEPLOY_USER" -g "$SERVICE_USER" -m 0750 "$BASE"
install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" -m 0755 "$BASE/releases" "$BASE/shared" "$BASE/shared/verified"

install -d -o root -g root -m 0700 "$CONFIG"
if [ -e "$CONFIG/backend.env" ]; then
  chown root:root "$CONFIG/backend.env"
  chmod 0600 "$CONFIG/backend.env"
  echo "Se conserva $CONFIG/backend.env"
else
  install -o root -g root -m 0600 "$HERE/backend.env.example" "$CONFIG/backend.env"
  echo "Creado $CONFIG/backend.env SIN rellenar"
fi

# --- Comando, sudo y servicio ------------------------------------------------

install -o root -g root -m 0755 "$HERE/bin/rc-backend-deploy" "$COMMAND"
install -o root -g root -m 0440 "$HERE/sudoers/remote-control-backend-deploy" \
  /etc/sudoers.d/remote-control-backend-deploy
install -o root -g root -m 0644 "$HERE/systemd/$SERVICE" "/etc/systemd/system/$SERVICE"
systemctl daemon-reload
systemctl enable --quiet "$SERVICE"

# --- Avisos ------------------------------------------------------------------

# Solo se mira: la configuracion de SSH es del administrador.
if sshd=$(sshd -T -C "user=$DEPLOY_USER,host=localhost,addr=127.0.0.1" 2>/dev/null); then
  grep -qx 'pubkeyauthentication yes' <<<"$sshd" || warn 'sshd no admite claves publicas'
  while read -r line; do
    warn "sshd limita quien entra y puede dejar fuera a $DEPLOY_USER: $line"
  done < <(grep -E '^(allow|deny)(users|groups) ' <<<"$sshd" || :)
fi
if ! systemctl is-active --quiet "$SERVICE" && [ -n "$(ss -Hltn 'sport = :3000')" ]; then
  warn 'otro proceso ya escucha en el puerto 3000: el backend no podra arrancar'
fi

cat <<TXT

Preparado. No se ha arrancado nada.
  Variables:  $CONFIG/backend.env
  Releases:   $BASE/releases
  Estado:     rc-backend-deploy status
  Logs:       journalctl -u $SERVICE
TXT
