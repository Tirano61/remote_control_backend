#!/bin/bash
#
# Arranca el artefacto tal como lo hara el servidor, contra un PostgreSQL local y
# desechable. Detecta lo que no ven ni los tests ni el compilador: una dependencia de
# produccion declarada como de desarrollo, o un modulo nativo que no carga.
#
#   DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres \
#     infra/backend/ci/smoke-test.sh backend.tar.gz

set -euo pipefail

artifact=$(realpath "$1")
: "${DATABASE_URL:?falta DATABASE_URL}"
[[ $DATABASE_URL =~ ^postgres(ql)?://[^/]*@(127\.0\.0\.1|localhost)(:[0-9]+)?/ ]] ||
  { echo 'smoke-test: solo contra un PostgreSQL local' >&2; exit 1; }

work=$(mktemp -d)
pid=
trap '[ -z "$pid" ] || kill "$pid" 2>/dev/null || :; rm -rf "$work"' EXIT
tar -xzf "$artifact" -C "$work"
cd "$work"

# Una base propia: la de los tests tiene otras tablas.
database=smoke_$(date +%s)_$$
node -e '
  const { Client } = require("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  client.connect().then(() => client.query(`CREATE DATABASE ${process.argv[1]}`)).then(() => client.end());
' "$database"

port=39417
start() { # entorno
  env -i PATH="$PATH" DATABASE_URL="${DATABASE_URL%/*}/$database" PORT=$port LISTEN_ADDRESS=127.0.0.1 \
    JWT_SECRET_KEY="$(openssl rand -hex 32)" DEVICE_JWT_SECRET="$(openssl rand -hex 32)" \
    NO_COLOR=1 "$@" node dist/main.js >"$work/log" 2>&1 &
  pid=$!
}
answers() { curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port$1" || :; }
expect() { # ruta estado
  for _ in $(seq 30); do
    [ "$(answers "$1")" = "$2" ] && { echo "ok  $1 -> $2"; return; }
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  echo "smoke-test: $1 no respondio $2" >&2
  cat "$work/log" >&2
  exit 1
}
stop() { # SIGTERM tiene que bastar
  kill "$pid"
  for _ in $(seq 10); do kill -0 "$pid" 2>/dev/null || { pid=; return; }; sleep 1; done
  echo 'smoke-test: no termino con SIGTERM' >&2
  exit 1
}

# En produccion, sin decir que origenes son los de la consola, no arranca.
start NODE_ENV=production
for _ in $(seq 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
if kill -0 "$pid" 2>/dev/null || ! grep -q 'CORS_ORIGINS es obligatoria' "$work/log"; then
  echo 'smoke-test: arranco en produccion sin CORS_ORIGINS' >&2
  cat "$work/log" >&2
  exit 1
fi
echo 'ok  produccion sin CORS_ORIGINS -> no arranca'

# En produccion no crea el esquema: con la base vacia responde, pero no esta lista.
start NODE_ENV=production CORS_ORIGINS=https://console.example.net
expect /health 200
expect /health/ready 503
stop

# Con el esquema de este commit, si.
start NODE_ENV=development
expect /health/ready 200
stop
start NODE_ENV=production CORS_ORIGINS=https://console.example.net
expect /health/ready 200
expect /auth/check-status 401
stop
echo 'smoke-test: correcto'
