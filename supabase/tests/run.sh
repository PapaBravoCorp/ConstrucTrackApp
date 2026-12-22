#!/usr/bin/env bash
# Rehearses the Wave 2 migrations and their rollback on a throwaway database.
# Usage: PGHOST=... PGUSER=postgres [PGPASSWORD=...] supabase/tests/run.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB=constructrack_migration_test
WAVE2=(20261223000100_org_roles_expand 20261223000200_workflow_functions_v2 20261223000300_signup_role_guard 20261223010000_rate_limits)
OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT

fail()  { echo "FAILED (line ${BASH_LINENO[0]})"; exit 1; }
q()     { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }
fresh() { psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB" 2>/dev/null; q -f tests/00_supabase_stub.sql; for f in migrations/00*.sql migrations/20261122*.sql; do q -1 -f "$f" >/dev/null 2>"$OUT/err" || { cat "$OUT/err"; exit 1; }; done; }
up()    { for m in "${WAVE2[@]}"; do q -1 -f "migrations/$m.sql"; done; }
down()  { for ((i=${#WAVE2[@]}-1; i>=0; i--)); do q -1 -f "rollbacks/${WAVE2[i]}.down.sql"; done; }
checks(){ q -f tests/10_wave2_checks.sql 2>&1 >/dev/null | sed -n 's/.*NOTICE:  //p; /ERROR/p' | tee "$OUT/checks"; if grep -q ERROR "$OUT/checks"; then exit 1; fi; }
schema(){ pg_dump -s -n public -d "$DB" | grep -v -E '^(--|\\(un)?restrict|$)'; }
data()  { q -At -c "SELECT t, md5(string_agg(r, E'\n' ORDER BY r)) FROM (
            SELECT 'profiles' t, to_jsonb(x)::text r FROM profiles x
  UNION ALL SELECT 'projects', to_jsonb(x)::text FROM projects x
  UNION ALL SELECT 'project_agents', to_jsonb(x)::text FROM project_agents x
  UNION ALL SELECT 'milestones', to_jsonb(x)::text FROM milestones x
  UNION ALL SELECT 'milestone_updates', to_jsonb(x)::text FROM milestone_updates x
  UNION ALL SELECT 'milestone_activity', to_jsonb(x)::text FROM milestone_activity x
  UNION ALL SELECT 'notifications', to_jsonb(x)::text FROM notifications x
  UNION ALL SELECT 'activity_log', to_jsonb(x)::text FROM activity_log x
  UNION ALL SELECT 'organizations', to_jsonb(x)::text FROM organizations x
  UNION ALL SELECT 'templates', to_jsonb(x)::text FROM templates x) s GROUP BY t ORDER BY t"; }

echo "== 1. Database as it is live today"
fresh; q -f tests/01_live_drift.sql; q -f tests/02_legacy_seed.sql >/dev/null
schema > "$OUT/schema.before"; data > "$OUT/data.before"

echo "== 2. Apply Wave 2A and check behaviour"
up; checks

echo "== 3. Roll back: schema and data must be identical to step 1"
down
schema > "$OUT/schema.after"; data > "$OUT/data.after"
diff "$OUT/schema.before" "$OUT/schema.after" || fail
echo "ok - schema identical"
diff "$OUT/data.before" "$OUT/data.after" || fail
echo "ok - data identical"

echo "== 4. Apply again after the rollback"
up; checks | tail -1

echo "== 5. Roll back after the new model has been used"
q -c "INSERT INTO project_assignments (organization_id,project_id,user_id,role) SELECT organization_id,'00000000-0000-0000-0000-000000000d03',id,CASE email WHEN 'm1@test' THEN 'manager' WHEN 'a1@test' THEN 'engineer' ELSE 'viewer' END FROM profiles WHERE email IN ('m1@test','a1@test','m2@test')"
q -o /dev/null -c "SELECT submit_milestone_update_v2('00000000-0000-0000-0000-000000000e31','00000000-0000-0000-0000-0000000000c1',25,'after switch',NULL,NULL,NULL)"
down
[ "$(q -At -c "SELECT (SELECT u.email FROM projects p JOIN profiles u ON u.id=p.manager_id WHERE p.name LIKE 'P3%')||' '||(SELECT count(*) FROM project_agents a JOIN projects p ON p.id=a.project_id WHERE p.name LIKE 'P3%')||' '||(SELECT count(*) FROM milestone_updates WHERE note='after switch')")" = "m1@test 2 1" ] || fail
echo "ok - manager, agents and submitted work survive in the old model"
[ "$(q -At -c "SELECT count(*) FROM rollback_archive.wave2 WHERE source='project_assignments' AND row_data->>'role'='viewer'")" = 1 ] || fail
echo "ok - viewer, which the old model cannot hold, is archived"
q -o /dev/null -c "SELECT approve_milestone_update((SELECT id FROM milestone_updates WHERE note='after switch'),'00000000-0000-0000-0000-0000000000b1',NULL,1)"
echo "ok - old backend can approve work submitted through the new one"
up

echo "== 6. Rollback refuses while a second organization exists"
q -c "INSERT INTO organizations (name) VALUES ('Second')"
if q -1 -f "rollbacks/${WAVE2[0]}.down.sql" 2>"$OUT/err"; then echo "FAILED: rollback should have refused"; exit 1; fi
grep -q 'Refusing rollback' "$OUT/err" || fail
echo "ok - refused"

echo "== 7. Clean database (future production): migrations only, no seed"
fresh; up
[ "$(q -At -c 'SELECT (SELECT count(*) FROM organizations)+(SELECT count(*) FROM profiles)')" = 0 ] || fail
echo "ok - no demo organization or admin created"

echo "== 8. Rate limiter"
[ "$(q -At -c "SELECT string_agg((hit_rate_limit('k',2,60) > 0)::text, ',') FROM generate_series(1,4)")" = "false,false,true,true" ] || fail
echo "ok - third attempt refused"
q -c "UPDATE rate_limits SET expires_at = now() - interval '1 second'"
[ "$(q -At -c "SELECT hit_rate_limit('k',2,60)")" = 0 ] || fail
echo "ok - allowed again after the window"
[ "$(q -At -c "SELECT has_function_privilege('authenticated','hit_rate_limit(text,integer,integer)','EXECUTE') OR has_table_privilege('anon','rate_limits','SELECT')")" = f ] || fail
echo "ok - not reachable by users"
echo "ALL PASSED"
