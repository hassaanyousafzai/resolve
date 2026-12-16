#!/bin/bash
set -eu
umask 077
data="$PWD/.pgdata"
if [ "${1:-}" = stop ]; then exec pg_ctl -D "$data" stop; fi
if [ ! -f "$data/PG_VERSION" ]; then
  if [ -e .env.local ]; then echo "Existing .env.local, refusing to overwrite" >&2; exit 1; fi
  password=$(openssl rand -hex 24)
  initdb -D "$data" -U resolve -A scram-sha-256 --pwfile=<(echo "$password") --locale=C -E UTF8
  sed -e "s/CHANGE_ME/$password/g" -e "s/^SESSION_SECRET=$/SESSION_SECRET=$(openssl rand -hex 32)/" .env.example > .env.local
fi
if ! pg_ctl -D "$data" status >/dev/null; then
  pg_ctl -D "$data" -l "$data/server.log" -o "-h 127.0.0.1 -p 55439 -k /tmp" start
fi
export PGPASSWORD=$(sed -n 's|^DATABASE_URL=postgres://resolve:\([a-f0-9]*\)@.*|\1|p' .env.local)
for name in resolve resolve_test; do
  if ! psql -X -h 127.0.0.1 -p 55439 -U resolve -d "$name" -c 'select 1' >/dev/null 2>&1; then
    createdb -h 127.0.0.1 -p 55439 -U resolve "$name"
  fi
done
