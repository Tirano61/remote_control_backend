#!/bin/bash
#
# Empaqueta el commit actual, ya compilado (`npm run build`), con sus dependencias de
# produccion para Linux.
#
#   infra/backend/ci/build-artifact.sh DIRECTORIO_DE_SALIDA
#
# Escribe `backend.tar.gz` y `backend.tar.gz.sha256`. El mismo commit con la misma
# version de Node da el mismo fichero, byte a byte.

set -euo pipefail
umask 022

output=$(mkdir -p "$1" && cd "$1" && pwd)
cd "$(dirname "$0")/../../.."

[ "$(uname -s)" = Linux ] || { echo 'build-artifact: solo en Linux, por los modulos nativos' >&2; exit 1; }
git diff --quiet HEAD || { echo 'build-artifact: hay cambios sin commit' >&2; exit 1; }
[ -f dist/main.js ] || { echo 'build-artifact: falta dist/; ejecutar npm run build' >&2; exit 1; }
commit=$(git rev-parse HEAD)

staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
cp package.json package-lock.json "$staging/"

# `--omit=optional`: TypeScript, ts-node y swc estan en el lockfile tambien como
# dependencias opcionales de TypeORM, y con `--omit=dev` solo entrarian (130 MB).
# `--ignore-scripts`: bcrypt trae el binario compilado; ningun paquete ejecuta codigo.
(cd "$staging" && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund)
rm "$staging/node_modules/.package-lock.json"

cp -r dist "$staging/dist"
rm -f "$staging"/dist/*.tsbuildinfo

cat >"$staging/RELEASE" <<TXT
commit $commit
platform $(node -p '`${process.platform}-${process.arch} abi-${process.versions.modules}`')
TXT

# Nunca variables ni claves, vengan de donde vengan.
if find "$staging" -path "$staging/node_modules" -prune -o \
  \( -name '.env*' -o -name '*.pem' -o -name '*.key' \) -print | grep -q .; then
  echo 'build-artifact: hay ficheros que no pueden ir en el artefacto' >&2
  exit 1
fi

tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$(git log -1 --format=%ct)" \
  -C "$staging" -cf - . | gzip -n9 >"$output/backend.tar.gz"
(cd "$output" && sha256sum backend.tar.gz | tee backend.tar.gz.sha256)
