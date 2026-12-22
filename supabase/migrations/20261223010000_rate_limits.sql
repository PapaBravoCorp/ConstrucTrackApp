-- =============================================================
-- 20261223010000_rate_limits.sql — Wave 2B
-- Atomic rate limiting for server-v2 (S-14). The old limiter reads, adds one
-- and writes back in separate steps, so parallel requests slip through, and
-- it needs kv_store_9bb778f6, a table that no migration creates.
-- Rollback: supabase/rollbacks/20261223010000_rate_limits.down.sql
-- =============================================================

CREATE TABLE public.rate_limits (
  key        TEXT PRIMARY KEY,
  hits       INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rate_limits TO service_role;

-- Counts one attempt. Returns 0 if allowed, or the seconds to wait.
CREATE FUNCTION public.hit_rate_limit(p_key TEXT, p_max INTEGER, p_window_seconds INTEGER)
RETURNS INTEGER LANGUAGE sql SET search_path = public AS $$
  INSERT INTO rate_limits AS r (key, hits, expires_at)
  VALUES (p_key, 1, now() + make_interval(secs => p_window_seconds))
  ON CONFLICT (key) DO UPDATE
    SET hits       = CASE WHEN r.expires_at <= now() THEN 1 ELSE r.hits + 1 END,
        expires_at = CASE WHEN r.expires_at <= now() THEN EXCLUDED.expires_at ELSE r.expires_at END
  RETURNING CASE WHEN hits <= p_max THEN 0
                 ELSE GREATEST(1, ceil(extract(epoch FROM expires_at - now()))::int) END;
$$;
REVOKE EXECUTE ON FUNCTION public.hit_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.hit_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;
