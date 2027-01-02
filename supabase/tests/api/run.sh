#!/usr/bin/env bash
# End-to-end tests of server-v2 on a throwaway database.
# Needs: psql, deno, and a PostgREST binary (POSTGREST=/path/to/postgrest).
# Usage: PGHOST=... PGUSER=postgres [PGPASSWORD=...] supabase/tests/api/run.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=constructrack_api_test; PORT=54998; SECRET=test-secret-that-is-at-least-32-characters
q() { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB" 2>/dev/null
q -f tests/00_supabase_stub.sql
for f in migrations/0*.sql migrations/20261122*.sql; do q -1 -f "$f" >/dev/null 2>&1; done
q -f tests/01_live_drift.sql; q -f tests/02_legacy_seed.sql >/dev/null
# Every timestamped migration after Wave 1, whatever the year
for f in $(ls migrations/2[0-9]*.sql | grep -v /20261122); do q -1 -f "$f" 2>/dev/null; done

LOG=$(mktemp)
PGRST_DB_URI="postgresql:///$DB" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_JWT_SECRET=$SECRET \
  PGRST_SERVER_PORT=$PORT PGRST_DB_MAX_ROWS=1000 "${POSTGREST:-postgrest}" >"$LOG" 2>&1 &
trap 'kill $! 2>/dev/null; rm -f "$LOG"' EXIT
for _ in $(seq 50); do curl -sf "localhost:$PORT/" -o /dev/null && break; sleep 0.2; done

b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
HEAD=$(printf '{"alg":"HS256","typ":"JWT"}' | b64).$(printf '{"role":"service_role"}' | b64)
export SERVICE_ROLE_KEY=$HEAD.$(printf %s "$HEAD" | openssl dgst -binary -sha256 -hmac "$SECRET" | b64)
export TEST_POSTGREST_URL=http://localhost:$PORT
HOST=${PGHOST:-localhost}
if [[ $HOST == /* ]]; then HOST=localhost; fi
export TEST_DATABASE_URL="postgres://${PGUSER:-postgres}:${PGPASSWORD:-}@$HOST:${PGPORT:-5432}/$DB"

deno check --no-lock --config functions/server-v2/deno.json functions/server-v2/index.ts
deno test --allow-net --allow-env --config functions/server-v2/deno.json --no-lock tests/api/api_test.ts || { tail -20 "$LOG"; exit 1; }
