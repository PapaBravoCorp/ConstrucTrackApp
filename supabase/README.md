# Database changes

## Making a change
1. Branch from `dev`. One concern per migration, so each can be rolled back alone.
2. Add `migrations/<timestamp>_<name>.sql` **and** `rollbacks/<timestamp>_<name>.down.sql`.
3. Never edit a migration that has been applied; add a new one.
4. Add checks to `tests/`. Run `PGHOST=... PGUSER=postgres supabase/tests/run.sh` against any throwaway Postgres.
5. Open a PR into `dev`. CI applies, rolls back, compares the schema and data with the starting point, and applies again.
6. Apply to Supabase only after the PR is merged. If Supabase records a different timestamp, rename the files to match (DEC-4).

Anything destructive (dropping a column, table or function) goes in its own later migration, after the replacement has been running.

## Rolling back
Run the `.down.sql` files newest first, each in a single transaction. Each file's header says what it keeps and any precondition.

| Layer | Undo |
|---|---|
| Frontend | Vercel → Deployments → previous production build → Instant Rollback |
| Backend choice | Set `VITE_API_FUNCTION` back to `server` and redeploy (from PR 3) |
| Database | `rollbacks/*.down.sql` |

## Changing what a role can do
Permissions are rows in `role_capabilities`. Example: let directors edit projects.

    INSERT INTO role_capabilities (scope, role, capability) VALUES ('organization', 'director', 'project.edit');

Ship it as a migration, with the matching `DELETE` as its rollback, and update the matrix in `tests/10_wave2_checks.sql`.
A new role also needs its name added to the `CHECK` on `profiles.org_role` or `project_assignments.role`.
