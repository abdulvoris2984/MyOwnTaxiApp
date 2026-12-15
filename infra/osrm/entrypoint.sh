#!/bin/sh
set -eu

if [ ! -f "/data/active-version.txt" ]; then
  echo "Активная версия графа OSRM не найдена (/data/active-version.txt) — выполни: npm run osrm:build" >&2
  sleep 10
  exit 1
fi

VERSION="$(tr -d '\r\n ' < /data/active-version.txt)"
GRAPH="/data/${VERSION}/city.osrm"

if [ ! -f "${GRAPH}.mldgr" ]; then
  echo "Файлы MLD-графа не найдены (${GRAPH}.mldgr) — выполни: npm run osrm:build" >&2
  sleep 10
  exit 1
fi

echo "Запускаю OSRM (MLD) на графе версии ${VERSION}…"
exec osrm-routed \
  --algorithm mld \
  --port 5000 \
  --max-table-size 100 \
  --max-matching-size 100 \
  --max-alternatives 3 \
  "${GRAPH}"
