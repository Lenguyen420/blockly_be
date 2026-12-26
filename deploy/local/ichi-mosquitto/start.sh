#!/bin/sh
set -eu
umask 077

runtime_dir=/run/ichi-mosquitto
password="$(cat /run/secrets/ichi_mqtt_password)"

case "${ICHI_MQTT_USERNAME:-}" in
  ''|*[!a-zA-Z0-9_-]*)
    echo "ICHI_MQTT_USERNAME must contain only letters, digits, underscores or hyphens." >&2
    exit 1
    ;;
esac

newline='
'
carriage_return="$(printf '\r')"
case "$password" in
  ''|*"$newline"*|*"$carriage_return"*)
    echo "ICHI_MQTT_PASSWORD must be a non-empty, single-line password." >&2
    exit 1
    ;;
esac

printf '%s:%s\n' "$ICHI_MQTT_USERNAME" "$password" > "$runtime_dir/passwd"
mosquitto_passwd -U "$runtime_dir/passwd"
printf 'user %s\ntopic readwrite ichi/#\n' "$ICHI_MQTT_USERNAME" > "$runtime_dir/acl"
printf -- '-u %s\n-P %s\n' "$ICHI_MQTT_USERNAME" "$password" > "$runtime_dir/client.conf"

chown root:mosquitto "$runtime_dir"
chmod 0710 "$runtime_dir"
chown mosquitto:mosquitto "$runtime_dir/passwd" "$runtime_dir/acl"

exec /docker-entrypoint.sh /usr/sbin/mosquitto -c /ichi/mosquitto.conf
