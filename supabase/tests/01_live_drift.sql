-- Known differences between the live database and migrations 001-007
-- (SECURITY_AUDIT.md L-7, L-10). Applied so the test starts from what is live.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE activity_log  DROP CONSTRAINT activity_log_entity_type_check;
DO $$ DECLARE t TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['organizations','project_assignments','milestone_dependencies','media_assets',
                           'milestone_activity','project_progress_snapshots','security_audit_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
BEGIN
  INSERT INTO public.profiles (id, name, email, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'name', 'User'),
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'role', 'Agent')
  );
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;
END;
$function$;
