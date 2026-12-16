#!/bin/bash
#
# Prueba el despliegue completo en un Ubuntu 24.04 DESECHABLE con systemd: prepara el
# servidor, despliega por SSH y provoca cada fallo. Usa los mismos scripts que
# produccion. Como montarlo: infra/backend/README.md.
#
#   touch /etc/rc-deploy-lab          # "esta maquina se puede destruir"
#   infra/backend/lab/lab.sh          # como root, unos 15 minutos
#
# NO prueba GitHub Actions: prueba lo que el workflow ejecuta.
#
# LAB_PORT cambia el puerto del backend SOLO en la copia que usa el laboratorio. En WSL
# hace falta si Windows ya usa el 3000: WSL publica en el localhost de Windows los
# puertos de la distro, y taparia al otro programa.
#
# Necesita Docker, Nginx, Node 24, git y un usuario sin privilegios `runner`. Crea sus
# propios PostgreSQL y coturn.

set -uo pipefail
export LC_ALL=C

[ -f /etc/rc-deploy-lab ] && [ "$(id -u)" = 0 ] ||
  { echo 'lab: solo como root en una maquina con /etc/rc-deploy-lab' >&2; exit 1; }

REPO=$(cd "$(dirname "$0")/../../.." && pwd)
W=/srv/rc-lab
PORT=${LAB_PORT:-3000}
INFRA=$W/infra
BASE=/opt/teamviewer-propio/backend
ENV_FILE=/etc/teamviewer-propio/backend.env
SERVICE=remote-control-backend
PG_IMAGE=$(sed -n 's/^ *image: \(postgres:.*\)/\1/p' "$REPO/.github/workflows/deploy.yml")
COTURN_IMAGE=$(sed -n 's/^ *image: \(coturn.*\)/\1/p' "$REPO/infra/coturn/compose.yaml")
DB=postgres://postgres:CANARIO-postgres@127.0.0.1:5433
failures=0 count=0

section() { printf '\n== %s\n' "$*"; }
check() { # descripcion comando...
  local name=$1; shift
  count=$((count + 1))
  if "$@" >/dev/null 2>&1; then echo "ok    $name"; else failures=$((failures + 1)); echo "FALLO $name"; fi
}
not() { ! "$@"; }
refuse() { local name=$1; shift; check "$name" not "$@"; }
says() { # descripcion texto comando...: falla, y por ese motivo
  local name=$1 text=$2; shift 2
  check "$name" refused_with "$text" "$@"
}
refused_with() { local text=$1 output; shift; output=$("$@" 2>&1) && return 1; grep -qF -- "$text" <<<"$output"; }
as_runner() { runuser -u runner -- env HOME=/home/runner "$@"; }

# --- Preparacion -------------------------------------------------------------

section 'Preparacion'
systemctl stop $SERVICE 2>/dev/null
docker rm -f lab-pg lab-coturn >/dev/null 2>&1
rm -rf $W /opt/teamviewer-propio /etc/teamviewer-propio /etc/sudoers.d/remote-control-backend-deploy \
  /etc/systemd/system/$SERVICE.service /var/lib/rc-backend-deploy
userdel deploy 2>/dev/null; userdel rc-backend 2>/dev/null
install -d -o runner -g runner $W $W/out
cp -r "$REPO/infra/backend" $INFRA
grep -rlE '\b3000\b' $INFRA/{bin,systemd,nginx,setup-vps.sh} | xargs sed -i "s/\b3000\b/$PORT/g"

docker run -d --name lab-pg --restart unless-stopped -e POSTGRES_PASSWORD=CANARIO-postgres \
  -p 127.0.0.1:5433:5432 "$PG_IMAGE" -c log_statement=ddl >/dev/null
docker run -d --name lab-coturn --network host --entrypoint turnserver "$COTURN_IMAGE" \
  -n --no-tls --listening-ip=127.0.0.1 --log-file=stdout >/dev/null
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
  -subj /CN=api.example.net -keyout $W/tls.key -out $W/tls.crt 2>/dev/null
sed -e "s#/etc/letsencrypt/live/api.example.net/fullchain.pem#$W/tls.crt#" \
  -e "s#/etc/letsencrypt/live/api.example.net/privkey.pem#$W/tls.key#" \
  "$INFRA/nginx/remote-control-backend.conf.example" >/etc/nginx/conf.d/rc-lab.conf
nginx -t 2>/dev/null && systemctl restart nginx

as_runner git clone -q "$REPO" $W/src && cd $W/src || exit 1
as_runner git config user.name lab; as_runner git config user.email lab@example.net
as_runner npm ci --no-audit --no-fund >$W/out/npm.log 2>&1

# Cada version es un commit de verdad, construido con el mismo script que el workflow.
build() { # nombre
  as_runner git commit -q --allow-empty -am "lab $1" &&
    as_runner npm run build >"$W/out/build-$1.log" 2>&1 &&
    as_runner infra/backend/ci/build-artifact.sh "$W/$1" >>"$W/out/build-$1.log" 2>&1 &&
    as_runner git rev-parse HEAD >"$W/$1/sha"
}
undo() { as_runner git checkout -q HEAD~1 -- . && as_runner git commit -q -m 'lab undo'; }
sha() { cat "$W/$1/sha"; }
digest() { cut -d' ' -f1 "$W/$1/backend.tar.gz.sha256"; }

for version in v1 v2 v3 v4 v5 v6 v7; do build $version; done

section '2. Build reproducible'
cp $W/v7/backend.tar.gz.sha256 $W/first
as_runner git checkout -q "$(sha v7)"; as_runner npm run build >/dev/null
as_runner infra/backend/ci/build-artifact.sh $W/again >/dev/null 2>&1
check 'el mismo commit da el mismo artefacto, byte a byte' cmp $W/first $W/again/backend.tar.gz.sha256
as_runner git checkout -q -

as_runner sed -i "s/^async function bootstrap() {/&\n  throw new Error('lab');/" src/main.ts
build crash; undo
as_runner sh -c 'echo "setTimeout(() => process.exit(1), 8000);" >>src/main.ts'
build late; undo
as_runner sed -i "0,/^  @UpdateDateColumn/s//  @Column({ type: 'text', nullable: true })\n  labOnly: string | null;\n\n&/" src/devices/entities/device.entity.ts
build migration; undo

section '3. Contenido del artefacto'
tar -tzf $W/v1/backend.tar.gz >$W/list
check 'lleva el codigo compilado' grep -qx ./dist/main.js $W/list
refuse 'sin fuentes, tests, scripts ni variables' grep -qE '^\./(src|test|scripts|infra|\.env|\.git)' $W/list
refuse 'sin TypeScript, Jest ni nest CLI' grep -qE '^\./node_modules/(typescript|jest|@nestjs/cli|ts-node)/' $W/list
refuse 'ni un binario de Windows en uso' grep -qE '\.(exe|dll)$' $W/list
check 'declara su commit' bash -c "tar -xzOf $W/v1/backend.tar.gz ./RELEASE | grep -qx 'commit $(sha v1)'"

section '9 y 10. Build y tests que fallan'
as_runner sh -c 'echo "const broken: number = \"x\";" >>src/app.module.ts'
refuse 'un error de tipos no compila' as_runner npm run build
refuse 'y sin commit no se empaqueta' as_runner infra/backend/ci/build-artifact.sh $W/broken
as_runner git checkout -q -- .
as_runner sh -c 'echo "it(\"lab\", () => expect(1).toBe(2));" >src/lab.spec.ts'
refuse 'un test que falla hace fallar el paso' as_runner npx jest src/lab.spec.ts
rm src/lab.spec.ts

# --- Servidor ----------------------------------------------------------------

section '4. Preparar el servidor'
ssh-keygen -q -t ed25519 -N '' -C github-actions -f $W/ci
ssh-keygen -q -t ed25519 -N '' -C otra -f $W/other
firewall() { nft list ruleset 2>/dev/null | sed 's/counter packets [0-9]* bytes [0-9]*//' | sort | sha256sum; }
mkdir -p /run/sshd # systemd lo crea con la primera conexion
before_ssh=$(sshd -T | sha256sum) before_fw=$(firewall)
says 'rechaza la clave privada' 'es la clave PRIVADA' "$INFRA/setup-vps.sh" $W/ci
check 'se ejecuta hasta el final' bash -c "'$INFRA/setup-vps.sh' $W/ci.pub | grep -q 'No se ha arrancado nada'"
refuse 'no arranca nada' systemctl is-active --quiet $SERVICE
check 'variables: root y 0600' test "$(stat -c %U:%a $ENV_FILE)" = root:600

# Canarios: si alguno aparece en una salida, hay una fuga.
sed -i -e "s#^DATABASE_URL=.*#DATABASE_URL=$DB/lab#" -e 's/^JWT_SECRET_KEY=.*/JWT_SECRET_KEY=CANARIO-jwt-usuario-0123456789abcdef/' \
  -e 's/^DEVICE_JWT_SECRET=.*/DEVICE_JWT_SECRET=CANARIO-jwt-dispositivo-0123456789abcdef/' \
  -e 's#^CORS_ORIGINS=.*#CORS_ORIGINS=https://consola.example.net#' \
  -e 's/^TURN_ENABLED=.*/TURN_ENABLED=true/' -e 's/^ICE_TURN_URLS=.*/ICE_TURN_URLS=turn:turn.example.net:3478?transport=udp/' \
  -e 's/^TURN_AUTH_SECRET=.*/TURN_AUTH_SECRET=CANARIO-turn-0123456789abcdef0123456789abcdef/' $ENV_FILE
env_hash=$(sha256sum $ENV_FILE)
"$INFRA/setup-vps.sh" $W/ci.pub >$W/out/setup.log 2>&1
check 'repetirlo conserva las variables' test "$(sha256sum $ENV_FILE)" = "$env_hash"

# El esquema, como haria una migracion: fuera del despliegue.
docker exec lab-pg createdb -U postgres lab
install -d -o runner $W/schema && tar -xzf $W/v1/backend.tar.gz -C $W/schema
(cd $W/schema && env DATABASE_URL=$DB/lab JWT_SECRET_KEY=a DEVICE_JWT_SECRET=b PORT=3999 NODE_ENV=development \
  timeout 8 node dist/main.js >/dev/null 2>&1)
schema_tables=$(docker exec lab-pg psql -U postgres -d lab -Atc "select count(*) from pg_tables where schemaname='public'")
check 'el esquema existe' test "$schema_tables" -gt 0
docker logs lab-pg >$W/pg-before.log 2>&1

check '(control: Nginx activo)' systemctl is-active --quiet nginx
coturn_answers() { docker exec lab-coturn turnutils_stunclient 127.0.0.1 | grep -q reflexive; }
check '(control: coturn responde antes de empezar)' coturn_answers
nginx_pid=$(systemctl show nginx -P MainPID)
coturn_start=$(docker inspect -f '{{.State.StartedAt}} {{.State.Pid}} {{.RestartCount}}' lab-coturn)

KEY=$(cat $W/ci)
KNOWN="127.0.0.1 $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
deploy() { # nombre [VAR=valor...]: el mismo script que ejecuta el workflow
  local name=$1; shift
  as_runner env VPS_HOST=127.0.0.1 VPS_SSH_KNOWN_HOSTS="$KNOWN" VPS_SSH_PRIVATE_KEY="$KEY" \
    GITHUB_STEP_SUMMARY=$W/out/summary "$@" \
    "$INFRA/ci/deploy-over-ssh.sh" "$W/$name/backend.tar.gz" "$(sha "$name")" "$(digest "$name")"
}
expect() { # descripcion estado nombre [VAR=valor...]
  local name=$1 wanted=$2 status log; shift 2
  count=$((count + 1)); log=$W/out/deploy-$count.log
  deploy "$@" >"$log" 2>&1; status=$?
  if [ $status = "$wanted" ]; then echo "ok    $name (salida $status)"; else
    failures=$((failures + 1)); echo "FALLO $name: salida $status, se esperaba $wanted"; sed 's/^/        /' "$log"; fi
  last=$log
}
active() { basename "$(readlink $BASE/current)"; }
is_active() { [ "$(active)" = "$(sha "$1")" ]; }
ready() { curl -fsS -m 5 http://127.0.0.1:$PORT/health/ready; }
SSH=(ssh -F /dev/null -i $W/ci -o BatchMode=yes -o UserKnownHostsFile=$W/known -o IdentitiesOnly=yes)
ci_ssh() { "${SSH[@]}" "$@"; }
upload() { ci_ssh deploy@127.0.0.1 "upload $1 $2" <"$3"; }
echo "$KNOWN" >$W/known

section '12. Falta de secretos'
expect 'sin la clave no se conecta' 1 v1 VPS_SSH_PRIVATE_KEY=
check 'y dice cual falta' grep -q 'Falta configurar en GitHub: VPS_SSH_PRIVATE_KEY' $last
expect 'sin ninguno' 1 v1 VPS_SSH_PRIVATE_KEY= VPS_HOST= VPS_SSH_KNOWN_HOSTS=

section '11. Fallos de SSH'
expect 'clave del servidor distinta: no se conecta' 1 v1 VPS_SSH_KNOWN_HOSTS="127.0.0.1 $(cut -d' ' -f1,2 $W/other.pub)"
check 'por verificacion estricta' grep -q 'Host key verification failed' $last
expect 'clave no autorizada' 1 v1 VPS_SSH_PRIVATE_KEY="$(cat $W/other)"
expect 'VPS_SSH_KNOWN_HOSTS de otro servidor' 1 v1 VPS_SSH_KNOWN_HOSTS="192.0.2.1 ${KNOWN#* }"
systemctl stop ssh.socket ssh.service 2>/dev/null
expect 'servidor que no responde' 1 v1
systemctl start ssh.socket
check 'no se ha instalado nada' test -z "$(ls $BASE/releases)"

section '4. Primera instalacion'
expect 'la primera falla: no hay adonde volver' 12 crash
expect 'la siguiente funciona (con la clave pegada desde Windows)' 0 v1 VPS_SSH_PRIVATE_KEY="$(sed 's/$/\r/' $W/ci)"
check 'release activa' is_active v1
check 'lista' ready
check 'corre como rc-backend' test "$(stat -c %U "/proc/$(systemctl show $SERVICE -P MainPID)")" = rc-backend
check 'solo escucha en loopback' test "$(ss -Hltn "sport = :$PORT" | awk '{print $4}')" = 127.0.0.1:$PORT
check 'arranca con el servidor' systemctl is-enabled --quiet $SERVICE
check 'por Nginx: /health' curl -fsSk --resolve api.example.net:443:127.0.0.1 https://api.example.net/health
refuse 'por Nginx: /health/ready no se publica' curl -fsSk --resolve api.example.net:443:127.0.0.1 https://api.example.net/health/ready
# Cada intento dice venir de una direccion distinta: Nginx la sustituye por la real.
login() { curl -sk --resolve api.example.net:443:127.0.0.1 -H "X-Forwarded-For: 198.51.100.$1" \
  --json '{"email":"lab@example.net","password":"Lab12345"}' https://api.example.net/auth/login; echo; }
for n in $(seq 12); do login "$n"; done >$W/out/logins
check 'por Nginx: los 10 primeros logins se comprueban' test "$(grep -c '"statusCode":401' $W/out/logins)" = 10
check 'y el resto no, aunque falsifique su direccion' test "$(grep -c AUTH_RATE_LIMITED $W/out/logins)" = 2

section '5 y 6. Actualizacion'
pid=$(systemctl show $SERVICE -P MainPID)
expect 'de v1 a v2' 0 v2
check 'release activa' is_active v2
refuse 'es un proceso nuevo' test "$(systemctl show $SERVICE -P MainPID)" = "$pid"
check 'el anterior cerro en orden, sin SIGKILL' bash -c "! journalctl -u $SERVICE --no-pager | grep -q SIGKILL"
expect 'repetir el mismo despliegue' 0 v2

section '8. Rollback'
expect 'release que no arranca' 10 crash
check 'vuelve a v2' is_active v2
check 'y esta lista' ready
check 'el resumen de GitHub lo cuenta como fallo' grep -q 'no quedo lista; la version anterior esta activa de nuevo' $W/out/summary
expect 'release que cae a los 8 s' 10 late
check 'vuelve a v2' is_active v2

section '7 y 15. Release con una migracion pendiente'
expect 'no se da por lista' 10 migration
check 'el motivo esta en el log del servidor' bash -c "journalctl -u $SERVICE --no-pager | grep -q 'lacks devices.labOnly'"
check 'y no en el de GitHub' bash -c "! grep -q labOnly $last"
check 'nadie creo la columna' test -z "$(docker exec lab-pg psql -U postgres -d lab -Atc "select 1 from information_schema.columns where column_name='labOnly'")"

section '13. Despliegues simultaneos'
deploy v3 >$W/out/a.log 2>&1 & first=$!
sleep 3
expect 'el segundo se rechaza' 1 v4
check 'y dice por que' grep -q 'hay otro despliegue en marcha' $last
check 'el primero termina bien' wait $first
check 'release activa' is_active v3

section 'Conexion cortada a mitad'
upload "$(sha late)" "$(digest late)" $W/late/backend.tar.gz >/dev/null
"${SSH[@]}" deploy@127.0.0.1 "activate $(sha late)" >$W/out/cut.log 2>&1 & cut=$!
sleep 4; kill -9 $cut; wait $cut 2>/dev/null
check 'se corto durante la activacion' is_active late
for _ in $(seq 60); do is_active v3 && ready >/dev/null 2>&1 && break; sleep 1; done
check 'el servidor termina solo y vuelve a v3' is_active v3
sleep 12
check 'y deja constancia' bash -c "tail -n 1 $BASE/shared/deployments.log | grep -q '$(sha v3) restaurada'"

section 'PostgreSQL caido durante el despliegue'
docker stop lab-pg >/dev/null
expect 'ni la nueva ni la anterior quedan listas' 11 v4
docker start lab-pg >/dev/null
for _ in $(seq 120); do ready >/dev/null 2>&1 && break; sleep 1; done
check 'al volver PostgreSQL, systemd la recupera sin nadie' ready
expect 'y el despliegue se puede repetir' 0 v4

section 'Caida del proceso'
kill -9 "$(systemctl show $SERVICE -P MainPID)"; sleep 8
check 'systemd lo levanta' ready

section 'Artefactos que no se aceptan'
says 'contenido alterado' 'no es el que se construyo' upload "$(sha v5)" "$(digest v5)" $W/v6/backend.tar.gz
says 'otro commit' 'no corresponde al commit' upload "$(sha v5)" "$(digest v6)" $W/v6/backend.tar.gz
says 'la release activa, con otro contenido' 'ya esta instalada con otro contenido' upload "$(sha v4)" "$(digest v5)" $W/v5/backend.tar.gz
check 'no queda nada a medias' test -z "$(find $BASE/releases -maxdepth 1 -name '.incoming*')"

section 'Releases que se conservan'
for version in v5 v6 v7; do expect "despliegue de $version" 0 $version; done
check 'quedan 5' test "$(ls $BASE/releases | wc -l)" = 5
check 'con la activa' test -d "$BASE/releases/$(sha v7)"
refuse 'sin las que fallaron' test -d "$BASE/releases/$(sha crash)"
check 'volver a mano, como root' /usr/local/sbin/rc-backend-deploy activate "$(sha v6)"
check 'release activa' is_active v6

section '14. Variables de entorno'
check 'intactas tras todos los despliegues' test "$(sha256sum $ENV_FILE)" = "$env_hash"
refuse 'deploy no las puede leer' runuser -u deploy -- cat $ENV_FILE
refuse 'ni desde el proceso' runuser -u deploy -- cat "/proc/$(systemctl show $SERVICE -P MainPID)/environ"
refuse 'rc-backend tampoco abre el fichero' runuser -u rc-backend -- cat $ENV_FILE

section '16. Permisos'
denied() { runuser -u deploy -- sudo -n "$@"; }
check 'sudo: una sola regla' test "$(sudo -l -U deploy | grep -c NOPASSWD)" = 1
for attempt in '/bin/bash -c id' '/usr/bin/systemctl stop remote-control-backend.service' \
  '/usr/bin/systemctl restart nginx' '/usr/bin/systemctl restart docker' \
  '/usr/bin/systemctl restart remote-control-backend.service nginx' '/usr/bin/cat /etc/shadow'; do
  # shellcheck disable=SC2086
  refuse "sudo $attempt" denied $attempt
done
refuse 'sin Docker' runuser -u deploy -- docker ps
refuse 'no puede cambiar su clave' runuser -u deploy -- sh -c 'echo x >>/var/lib/rc-backend-deploy/.ssh/authorized_keys'
refuse 'ni el comando de despliegue' runuser -u deploy -- sh -c 'echo x >>/usr/local/sbin/rc-backend-deploy'
refuse 'rc-backend no puede escribir en la release' runuser -u rc-backend -- touch $BASE/current/x
says 'la clave no da una shell' 'uso: upload' ci_ssh deploy@127.0.0.1
says 'ni ejecuta otra cosa' 'uso: upload' ci_ssh deploy@127.0.0.1 id
says 'ni encadena ordenes' 'uso: upload' ci_ssh deploy@127.0.0.1 'status; id'
says 'ni sale de releases/' 'uso: upload' ci_ssh deploy@127.0.0.1 'activate ../../etc'
refuse 'ni transfiere ficheros' scp -F /dev/null -i $W/ci -o BatchMode=yes -o UserKnownHostsFile=$W/known deploy@127.0.0.1:/etc/passwd $W/stolen
"${SSH[@]}" -N -L 127.0.0.1:15433:127.0.0.1:5433 deploy@127.0.0.1 >$W/out/tunnel.log 2>&1 & tunnel=$!
sleep 2
# PostgreSQL contesta un byte a un SSLRequest.
pg_answers() { timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1; printf '\\0\\0\\0\\10\\4\\322\\26\\57' >&3; head -c1 <&3 | grep -q ."; }
check '(control: PostgreSQL contesta directamente)' pg_answers 5433
refuse 'ni abre un tunel hasta el' pg_answers 15433
kill $tunnel
check 'status si' ci_ssh deploy@127.0.0.1 status

section '15. Sin DDL en produccion'
docker logs lab-pg >$W/pg-after.log 2>&1
ddl() { tail -n +$(($(wc -l <$W/pg-before.log) + 1)) $W/pg-after.log | grep -E 'statement: +(CREATE|ALTER|DROP)'; }
check '(control: PostgreSQL registra el DDL)' grep -qE 'statement: +CREATE TABLE' $W/pg-before.log
refuse 'ninguna sentencia DDL en todos los despliegues' ddl

section '17. Secretos en los logs'
journalctl --no-pager SYSLOG_IDENTIFIER=rc-backend-deploy + _SYSTEMD_UNIT=$SERVICE.service >$W/out/journal.log 2>&1
check '(control: hay logs del backend y del despliegue)' bash -c "grep -q 'Nest application successfully started' $W/out/journal.log && grep -q 'rc-backend-deploy.*activa' $W/out/journal.log"
refuse 'ningun canario en despliegues, builds, journal ni resumen' grep -rlF CANARIO $W/out
refuse 'ni la clave privada' grep -rlF "$(sed -n 2p $W/ci)" $W/out
refuse 'ni en los artefactos' bash -c "for f in $W/v*/backend.tar.gz; do tar -xzOf \$f; done | grep -q CANARIO"

section '18. Aislamiento'
check 'Nginx: el mismo proceso' test "$(systemctl show nginx -P MainPID)" = "$nginx_pid"
check 'coturn: el mismo contenedor, sin reinicios' test "$(docker inspect -f '{{.State.StartedAt}} {{.State.Pid}} {{.RestartCount}}' lab-coturn)" = "$coturn_start"
check 'coturn responde' coturn_answers
check 'SSH del servidor sin cambios' test "$(sshd -T | sha256sum)" = "$before_ssh"
check 'cortafuegos sin cambios' test "$(firewall)" = "$before_fw"

section 'Historial del servidor'
cat $BASE/shared/deployments.log
printf '\n%s comprobaciones, %s fallos\n' $count $failures
[ $failures = 0 ]
