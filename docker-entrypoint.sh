#!/bin/sh
# Start the app as the unprivileged `node` user.
#
# The database directory is a mount, and hosts (docker compose's ./data, a
# Railway volume) hand it over owned by root — as do databases written before
# the image stopped running as root. So start as root, take ownership of that
# one directory, and drop privileges for good before any app code runs.
set -e

if [ "$(id -u)" = "0" ]; then
  data_dir="$(dirname "${DB_PATH:-/data/monitor.db}")"
  mkdir -p "$data_dir"
  chown -R node:node "$data_dir"
  exec su-exec node "$@"
fi

exec "$@"
