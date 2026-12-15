#!/bin/sh
set -eu

if [ "$#" -gt 0 ]; then
  exec java ${JAVA_OPTS:--Xmx2g} -jar /photon/photon.jar "$@"
fi

if [ ! -d "/data/photon_data" ]; then
  echo "Индекс Photon не найден в /data/photon_data — сначала выполни: npm run photon:build" >&2
  sleep 10
  exit 1
fi

exec java ${JAVA_OPTS:--Xmx1g} -jar /photon/photon.jar serve \
  -listen-ip 0.0.0.0 \
  -listen-port 2322 \
  -data-dir /data \
  -default-language "${PHOTON_DEFAULT_LANG:-ru}"
