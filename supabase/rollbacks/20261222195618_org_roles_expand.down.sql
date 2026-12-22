-- Rolls back 20261222195618_org_roles_expand.sql.
-- Order: roll back signup_role_guard and workflow_functions_v2 first, and point the frontend at "server".
-- Run in one transaction (psql -1, or a single execute call).
--
-- What it keeps: all projects, milestones, updates, users, and the legacy
-- manager/agent links (the compat triggers kept them current).
-- What the old model cannot represent (org roles, viewers, extra managers,
-- org templates) is copied to schema rollback_archive first.
-- The drift reconciliation (section 0) is not undone: it is a no-op on live.

SET LOCAL lock_timeout = '5s';

-- The old model has no organizations: every Admin would see every client's
-- data. Refuse if a second organization exists, unless explicitly overridden.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.organizations WHERE id <> '00000000-0000-4000-8000-000000000001')
     AND COALESCE(current_setting('wave2.allow_multi_org_rollback', true), '') <> 'yes' THEN
    RAISE EXCEPTION 'Refusing rollback: other organizations exist and their data would no longer be separated. Fix forward, or SET wave2.allow_multi_org_rollback = ''yes'' if it is only test data.';
  END IF;
END $$;

-- 1. Archive
CREATE SCHEMA IF NOT EXISTS rollback_archive;
REVOKE ALL ON SCHEMA rollback_archive FROM PUBLIC;
CREATE TABLE IF NOT EXISTS rollback_archive.wave2 (
  archived_at TIMESTAMPTZ NOT NULL DEFAULT now(), source TEXT NOT NULL, row_data JSONB NOT NULL);
INSERT INTO rollback_archive.wave2 (source, row_data)
  SELECT 'project_assignments', to_jsonb(t) FROM public.project_assignments t
  UNION ALL SELECT 'organizations', to_jsonb(t) FROM public.organizations t
  UNION ALL SELECT 'role_capabilities', to_jsonb(t) FROM public.role_capabilities t
  UNION ALL SELECT 'templates', to_jsonb(t) FROM public.templates t WHERE t.organization_id IS NOT NULL
  UNION ALL SELECT 'profiles', jsonb_build_object('id', id, 'organization_id', organization_id,
              'org_role', org_role, 'is_platform_admin', is_platform_admin) FROM public.profiles;

-- 2. Compatibility layer FIRST, so clearing the new tables cannot touch
--    the legacy columns.
DROP TRIGGER compat_assignments_sync_legacy ON public.project_assignments;
DROP TRIGGER compat_project_agents_sync     ON public.project_agents;
DROP TRIGGER compat_projects_sync_manager   ON public.projects;
DROP TRIGGER compat_projects_fill_org       ON public.projects;
DROP TRIGGER compat_milestones_fill_org     ON public.milestones;
DROP TRIGGER compat_activity_log_fill_org   ON public.activity_log;
DROP TRIGGER compat_notifications_fill_org  ON public.notifications;
DROP FUNCTION public.compat_sync_legacy();
DROP FUNCTION public.compat_sync_agent();
DROP FUNCTION public.compat_sync_manager();
DROP FUNCTION public.compat_assign(UUID, UUID, TEXT);
DROP FUNCTION public.compat_fill_organization();

-- 3. Capabilities
DROP FUNCTION public.project_capabilities(UUID, UUID);
DROP FUNCTION public.org_capabilities(UUID);
DROP TABLE public.role_capabilities;

-- 4. Project assignments back to the 002 definition (empty)
DELETE FROM public.project_assignments;
DROP INDEX public.idx_project_assignments_user;
ALTER TABLE public.project_assignments
  DROP CONSTRAINT project_assignments_user_org_fkey,
  DROP CONSTRAINT project_assignments_project_org_fkey,
  DROP CONSTRAINT project_assignments_project_user_key,
  DROP CONSTRAINT project_assignments_role_check,
  ALTER COLUMN organization_id DROP NOT NULL,
  ALTER COLUMN project_id      DROP NOT NULL,
  ALTER COLUMN user_id         DROP NOT NULL,
  ADD CONSTRAINT project_assignments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE,
  ADD CONSTRAINT project_assignments_user_id_fkey    FOREIGN KEY (user_id)    REFERENCES public.profiles(id) ON DELETE CASCADE,
  ADD CONSTRAINT project_assignments_role_check CHECK (role IN ('PRIMARY_AGENT', 'SECONDARY_AGENT', 'PROJECT_MANAGER', 'OWNER'));

-- 5. Clear organization links, then columns
UPDATE public.projects                   SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.milestones                 SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.notifications              SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.activity_log               SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.media_assets               SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.milestone_dependencies     SET organization_id = NULL WHERE organization_id IS NOT NULL;
UPDATE public.project_progress_snapshots SET organization_id = NULL WHERE organization_id IS NOT NULL;

ALTER TABLE public.templates DROP COLUMN organization_id;
ALTER TABLE public.projects  DROP CONSTRAINT projects_id_organization_key;
ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_id_organization_key,
  DROP CONSTRAINT profiles_org_membership_check,
  DROP CONSTRAINT profiles_platform_admin_has_no_org_check,
  DROP COLUMN organization_id,
  DROP COLUMN org_role,
  DROP COLUMN is_platform_admin;
ALTER TABLE public.organizations DROP COLUMN status;

-- 6. Remove organizations, except any referenced by append-only
--    milestone_activity rows (deleting those is blocked by design).
DELETE FROM public.organizations o
WHERE NOT EXISTS (SELECT 1 FROM public.milestone_activity a WHERE a.organization_id = o.id);

DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE name = 'org_roles_expand';
  END IF;
END $$;
