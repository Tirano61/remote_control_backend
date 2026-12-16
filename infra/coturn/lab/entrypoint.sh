#!/bin/sh
#
# Arranque del coturn del laboratorio: certificado de usar y tirar y la MISMA
# generacion de configuracion que produccion. Todo queda en tmpfs.

set -eu
umask 077

[ "${LAB_ALLOWED_PEERS:-}" != none ] || unset LAB_ALLOWED_PEERS

sh /infra/lab/make-certificate.sh /etc/coturn/tls "$TURN_REALM"
sh /infra/bin/render-config.sh --lab --output /etc/coturn/conf

if [ -n "${LAB_EXTRA_DIRECTIVES:-}" ]; then
  chmod u+w /etc/coturn/conf/turnserver.conf
  printf '%s\n' "$LAB_EXTRA_DIRECTIVES" | tr ',' '\n' >>/etc/coturn/conf/turnserver.conf
fi

# En el entorno solo lo necesitaba render-config.
unset TURN_AUTH_SECRET TURN_AUTH_SECRET_PREVIOUS
exec turnserver -c /etc/coturn/conf/turnserver.conf
