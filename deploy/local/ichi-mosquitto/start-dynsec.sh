#!/bin/sh
set -eu
umask 077

runtime_dir=/run/ichi-mosquitto
password="$(cat /run/secrets/ichi_mqtt_admin_password)"

newline='
'
carriage_return="$(printf '\r')"
case "$password" in
  ''|*"$newline"*|*"$carriage_return"*)
    echo "ICHI_MQTT_ADMIN_PASSWORD must be a non-empty, single-line password." >&2
    exit 1
    ;;
esac

printf '%s\n' "$password" > "$runtime_dir/admin-password"
printf -- '-u admin\n-P %s\n' "$password" > "$runtime_dir/admin.conf"
chown root:mosquitto "$runtime_dir"
chmod 0710 "$runtime_dir"
chown mosquitto:mosquitto "$runtime_dir/admin-password"

exec /docker-entrypoint.sh /usr/sbin/mosquitto -c /ichi/mosquitto-dynsec.conf
