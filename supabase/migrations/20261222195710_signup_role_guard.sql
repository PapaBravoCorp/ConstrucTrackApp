-- =============================================================
-- 20261222195710_signup_role_guard.sql — Wave 2A, part 3 of 3
-- S-4: sign-up metadata is written by the client, so it must never decide
-- a role. Every new account starts as 'Agent' with no organization.
-- Rollback: supabase/rollbacks/20261222195710_signup_role_guard.down.sql
--
-- Visible effect until the switch to server-v2: a Manager or Admin created
-- from the current Users screen starts as Agent; set the role once more
-- with the role dropdown on the same screen.
-- =============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  INSERT INTO public.profiles (id, name, email, role)
  VALUES (NEW.id, COALESCE(NEW.raw_user_meta_data->>'name', 'User'), NEW.email, 'Agent');
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;
END;
$function$;
