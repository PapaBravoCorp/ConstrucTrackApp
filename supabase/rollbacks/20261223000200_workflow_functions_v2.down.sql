-- Rolls back 20261223000200_workflow_functions_v2.sql. No data is affected.
-- Point the frontend back at "server" first: server-v2 calls these functions.
-- Run in one transaction (psql -1, or a single execute call).

DROP FUNCTION IF EXISTS public.review_milestone_update_v2(UUID, UUID, TEXT, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.submit_milestone_update_v2(UUID, UUID, INTEGER, TEXT, TEXT[], DOUBLE PRECISION, DOUBLE PRECISION);

DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE name = 'workflow_functions_v2';
  END IF;
END $$;
