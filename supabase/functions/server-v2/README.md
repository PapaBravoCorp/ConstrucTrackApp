# server-v2

The API for organizations and project roles. It is deployed next to `server` and nothing uses it until the frontend's `VITE_API_FUNCTION` points here. To undo it, delete the function.

## Rules
1. Permissions come from the `role_capabilities` table, through `lib/access.ts`. Routes ask for a capability, never a role.
2. The database client bypasses row level security, so call `requireProject`, `requireMilestone`, `requireOrg` or `requirePlatform` before touching data.
3. A project someone cannot see is "not found"; a visible project with a missing permission is "forbidden".
4. What viewers see is listed field by field in `lib/views.ts`. New columns stay hidden until added there.
5. A new route with an ID must be added to the isolation test, or CI fails.

## Settings (Supabase → Edge Functions → Secrets)
| Name | Needed | Purpose |
|---|---|---|
| `SUPABASE_URL`, `SERVICE_ROLE_KEY` | already set | Database access |
| `CRON_SECRET` | for scheduled jobs | Sent as `x-cron-secret`. Until it is set, every `/cron` call is refused |
| `APP_URL` | for password reset | Site address used in the reset email |
| `ALLOWED_ORIGINS` | at launch | Replaces the default list and turns preview sites off |

Deploy with JWT verification **off**: password reset and browser pre-flight requests have no session, and the function checks sessions itself.

## Differences from `server`
- Project progress and the team can no longer be changed through `PUT /projects/:id`. Use `PUT /projects/:id/team`.
- New: `/me`, `/platform/*`, `/projects/review-queue`, `/projects/:id/activity`, `/projects/:id/team`, `/projects/:id/assignable`.
- `/users/by-role/:role` is replaced by `/users` and `/projects/:id/assignable`.
- `/kv` is gone. So are `/cron/process-notifications`, which marked notifications as delivered without sending anything, and `/cron/refresh-dashboard-mv`, because the dashboard is now read live.
- Deadline reminders are really limited to once a day. The old duplicate check never matched.
- Progress snapshots use each milestone's weight. The old ones used a column that is never filled, so progress was always 0.

## Tests
`supabase/tests/api/run.sh` runs this code against a real Postgres and PostgREST. Supabase Auth is simulated.
