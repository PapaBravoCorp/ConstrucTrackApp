-- Rolls back 20261223010000_rate_limits.sql. Only counters are lost.
-- Delete the server-v2 function (or stop using it) first: it needs this.
-- Run in one transaction (psql -1, or a single execute call).

DROP FUNCTION IF EXISTS public.hit_rate_limit(TEXT, INTEGER, INTEGER);
DROP TABLE IF EXISTS public.rate_limits;

DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE name = 'rate_limits';
  END IF;
END $$;
