#!/bin/sh
set -eu

lineage=/etc/letsencrypt/live/ichi
[ "${RENEWED_LINEAGE:-$lineage}" = "$lineage" ] || exit 0

target=/etc/blockly/ichi/tls
install -d -m 0750 -o root -g 1883 "$target"
install -m 0644 "$lineage/fullchain.pem" "$target/fullchain.pem"
install -m 0600 -o 1883 -g 1883 "$lineage/privkey.pem" "$target/privkey.pem"

broker=$(docker ps -q --filter label=com.docker.compose.project=blockly \
  --filter label=com.docker.compose.service=ichi-mosquitto)
if [ -n "$broker" ]; then
  docker kill --signal=HUP "$broker"
fi
nginx -t
systemctl reload nginx
