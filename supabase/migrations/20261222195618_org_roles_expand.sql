-- =============================================================
-- 20261222195618_org_roles_expand.sql — Wave 2A, part 1 of 3 (EXPAND)
-- Organizations, organization roles, project roles, capabilities.
-- Design: ROLE_MODEL.md. Rollback: supabase/rollbacks/20261222195618_org_roles_expand.down.sql
--
-- The deployed "server" function keeps working unchanged:
--   * legacy columns/tables (profiles.role, projects.manager_id,
--     project_agents) are kept and stay correct
--   * compat_* triggers mirror writes BOTH ways, so either backend can
--     serve traffic and the later switch can be reversed
-- compat_* objects are removed in the CONTRACT step (Wave 2E).
-- =============================================================

SET LOCAL lock_timeout = '5s';

-- -------------------------------------------------------------
-- 0. Reconcile known drift (no-ops on the current live database;
--    needed so a clean database built from migrations behaves the same)
-- -------------------------------------------------------------
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.activity_log  DROP CONSTRAINT IF EXISTS activity_log_entity_type_check;

ALTER TABLE public.organizations              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_assignments        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.milestone_dependencies     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_assets               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.milestone_activity         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_progress_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_logs        ENABLE ROW LEVEL SECURITY;

-- -------------------------------------------------------------
-- 1. Organizations and profiles
-- -------------------------------------------------------------
ALTER TABLE public.organizations
  ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
    CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended'));

ALTER TABLE public.profiles
  ADD COLUMN organization_id UUID
    CONSTRAINT profiles_organization_id_fkey REFERENCES public.organizations(id) ON DELETE RESTRICT,
  ADD COLUMN org_role TEXT
    CONSTRAINT profiles_org_role_check CHECK (org_role IN ('org_admin', 'director', 'member')),
  ADD COLUMN is_platform_admin BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT profiles_org_membership_check
    CHECK ((organization_id IS NULL) = (org_role IS NULL)),
  ADD CONSTRAINT profiles_platform_admin_has_no_org_check
    CHECK (NOT (is_platform_admin AND organization_id IS NOT NULL)),
  ADD CONSTRAINT profiles_id_organization_key UNIQUE (id, organization_id);

CREATE INDEX idx_profiles_organization ON public.profiles(organization_id);

ALTER TABLE public.projects
  ADD CONSTRAINT projects_id_organization_key UNIQUE (id, organization_id);

-- NULL organization_id = system template (visible to every organization)
ALTER TABLE public.templates
  ADD COLUMN organization_id UUID
    CONSTRAINT templates_organization_id_fkey REFERENCES public.organizations(id) ON DELETE CASCADE;

-- -------------------------------------------------------------
-- 2. Capabilities: the single definition of "who may do what".
--    Changing a role's permissions is a data migration on this table;
--    no function or backend code changes.
-- -------------------------------------------------------------
CREATE TABLE public.role_capabilities (
  scope      TEXT NOT NULL CHECK (scope IN ('platform', 'organization', 'project')),
  role       TEXT NOT NULL,
  capability TEXT NOT NULL,
  PRIMARY KEY (scope, role, capability)
);
ALTER TABLE public.role_capabilities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.role_capabilities FROM PUBLIC, anon, authenticated;

INSERT INTO public.role_capabilities (scope, role, capability) VALUES
  ('platform',     'platform_admin', 'platform.orgs.manage'),
  ('platform',     'platform_admin', 'platform.templates.manage'),
  ('platform',     'platform_admin', 'platform.stats.view'),

  ('organization', 'org_admin', 'org.users.manage'),
  ('organization', 'org_admin', 'org.templates.manage'),
  ('organization', 'org_admin', 'org.activity.view'),
  ('organization', 'org_admin', 'project.create'),
  ('organization', 'org_admin', 'project.delete'),
  ('organization', 'org_admin', 'project.view.full'),
  ('organization', 'org_admin', 'project.team.manage'),
  ('organization', 'org_admin', 'project.edit'),
  ('organization', 'org_admin', 'update.review'),

  ('organization', 'director',  'org.activity.view'),
  ('organization', 'director',  'project.view.full'),
  ('organization', 'director',  'update.review'),
  -- 'member' has no organization-wide capabilities, by design

  ('project',      'manager',   'project.view.full'),
  ('project',      'manager',   'project.team.manage'),
  ('project',      'manager',   'project.edit'),
  ('project',      'manager',   'update.submit'),
  ('project',      'manager',   'update.review'),

  ('project',      'engineer',  'project.view.full'),
  ('project',      'engineer',  'update.submit'),

  ('project',      'viewer',    'project.view.filtered');

-- -------------------------------------------------------------
-- 3. Project assignments (table exists since 002, 0 rows, unused)
-- -------------------------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.project_assignments) THEN
    RAISE EXCEPTION 'project_assignments is expected to be empty before Wave 2A';
  END IF;
END $$;

ALTER TABLE public.project_assignments
  DROP CONSTRAINT project_assignments_role_check,
  DROP CONSTRAINT project_assignments_project_id_fkey,
  DROP CONSTRAINT project_assignments_user_id_fkey,
  ALTER COLUMN organization_id SET NOT NULL,
  ALTER COLUMN project_id      SET NOT NULL,
  ALTER COLUMN user_id         SET NOT NULL,
  ADD CONSTRAINT project_assignments_role_check CHECK (role IN ('manager', 'engineer', 'viewer')),
  ADD CONSTRAINT project_assignments_project_user_key UNIQUE (project_id, user_id),
  -- Composite keys: the database itself refuses to assign a user from one
  -- organization to a project of another, whatever the calling code does.
  ADD CONSTRAINT project_assignments_project_org_fkey
    FOREIGN KEY (project_id, organization_id) REFERENCES public.projects(id, organization_id) ON DELETE CASCADE,
  ADD CONSTRAINT project_assignments_user_org_fkey
    FOREIGN KEY (user_id, organization_id) REFERENCES public.profiles(id, organization_id) ON DELETE CASCADE;

CREATE INDEX idx_project_assignments_user ON public.project_assignments(user_id);

-- -------------------------------------------------------------
-- 4. Backfill existing data into a demo organization.
--    Skipped on an empty database, so a clean production database
--    starts with no organizations and no platform admin.
-- -------------------------------------------------------------
DO $$
DECLARE
  c_demo CONSTANT UUID := '00000000-0000-4000-8000-000000000001';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.projects WHERE organization_id IS NULL)
     AND NOT EXISTS (SELECT 1 FROM public.profiles) THEN
    RETURN;
  END IF;

  INSERT INTO public.organizations (id, name) VALUES (c_demo, 'Demo Organization')
  ON CONFLICT (id) DO NOTHING;

  UPDATE public.projects                   SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.milestones                 SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.notifications              SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.activity_log               SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.media_assets               SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.milestone_dependencies     SET organization_id = c_demo WHERE organization_id IS NULL;
  UPDATE public.project_progress_snapshots SET organization_id = c_demo WHERE organization_id IS NULL;
  -- milestone_activity is append-only (trg_immutable_activity). Its history
  -- is left untouched; readers scope it by project_id, which is always set.

  -- The longest-standing Admin is the platform owner; other Admins become
  -- organization admins.
  UPDATE public.profiles SET is_platform_admin = true
  WHERE id = (SELECT id FROM public.profiles WHERE role = 'Admin' ORDER BY created_at, id LIMIT 1);

  UPDATE public.profiles
  SET organization_id = c_demo,
      org_role = CASE WHEN role = 'Admin' THEN 'org_admin' ELSE 'member' END
  WHERE NOT is_platform_admin;

  INSERT INTO public.project_assignments (organization_id, project_id, user_id, role)
  SELECT c_demo, p.id, p.manager_id, 'manager'
  FROM public.projects p JOIN public.profiles u ON u.id = p.manager_id
  WHERE u.organization_id = c_demo;

  -- One role per person per project: a manager who was also listed as an
  -- agent stays manager (managers can submit updates too).
  INSERT INTO public.project_assignments (organization_id, project_id, user_id, role, assigned_at)
  SELECT c_demo, a.project_id, a.agent_id, 'engineer', a.assigned_at
  FROM public.project_agents a JOIN public.profiles u ON u.id = a.agent_id
  WHERE u.organization_id = c_demo
  ON CONFLICT (project_id, user_id) DO NOTHING;
END $$;

-- -------------------------------------------------------------
-- 5. Capability resolution (used by server-v2 and the _v2 functions)
-- -------------------------------------------------------------
CREATE FUNCTION public.org_capabilities(p_user_id UUID)
RETURNS TEXT[] LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE(array_agg(DISTINCT rc.capability ORDER BY rc.capability), '{}')
  FROM profiles u
  LEFT JOIN organizations o ON o.id = u.organization_id
  JOIN role_capabilities rc
    ON (rc.scope = 'platform'     AND rc.role = 'platform_admin' AND u.is_platform_admin)
    OR (rc.scope = 'organization' AND rc.role = u.org_role       AND o.status = 'active')
  WHERE u.id = p_user_id AND u.is_active IS TRUE;
$$;

-- Empty array = no access: unknown project, other organization, not
-- assigned, inactive user, suspended organization, or platform admin.
CREATE FUNCTION public.project_capabilities(p_user_id UUID, p_project_id UUID)
RETURNS TEXT[] LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE(array_agg(DISTINCT rc.capability ORDER BY rc.capability), '{}')
  FROM profiles u
  JOIN organizations o ON o.id = u.organization_id AND o.status = 'active'
  JOIN projects p      ON p.id = p_project_id AND p.organization_id = u.organization_id
  LEFT JOIN project_assignments pa ON pa.project_id = p.id AND pa.user_id = u.id
  JOIN role_capabilities rc
    ON (rc.scope = 'organization' AND rc.role = u.org_role)
    OR (rc.scope = 'project'      AND rc.role = pa.role)
  WHERE u.id = p_user_id AND u.is_active IS TRUE;
$$;

REVOKE EXECUTE ON FUNCTION public.org_capabilities(UUID)           FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.project_capabilities(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.org_capabilities(UUID)           TO service_role;
GRANT  EXECUTE ON FUNCTION public.project_capabilities(UUID, UUID) TO service_role;

-- -------------------------------------------------------------
-- 6. Compatibility layer (temporary; dropped in Wave 2E)
--    pg_trigger_depth() > 1 means "caused by the other direction's
--    trigger or a cascade", so the mirrors never loop.
-- -------------------------------------------------------------

-- 6a. The old backend inserts rows without organization_id: fill it in.
CREATE FUNCTION public.compat_fill_organization()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  c_demo CONSTANT UUID := '00000000-0000-4000-8000-000000000001';
BEGIN
  IF NEW.organization_id IS NOT NULL THEN RETURN NEW; END IF;

  IF TG_TABLE_NAME = 'milestones' THEN
    SELECT organization_id INTO NEW.organization_id FROM projects WHERE id = NEW.project_id;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    SELECT organization_id INTO NEW.organization_id FROM profiles WHERE id = NEW.created_by;
    IF NEW.organization_id IS NULL THEN
      SELECT id INTO NEW.organization_id FROM organizations WHERE id = c_demo;
    END IF;
  ELSE -- activity_log, notifications
    SELECT organization_id INTO NEW.organization_id FROM profiles WHERE id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER compat_projects_fill_org      BEFORE INSERT ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.compat_fill_organization();
CREATE TRIGGER compat_milestones_fill_org    BEFORE INSERT ON public.milestones
  FOR EACH ROW EXECUTE FUNCTION public.compat_fill_organization();
CREATE TRIGGER compat_activity_log_fill_org  BEFORE INSERT ON public.activity_log
  FOR EACH ROW EXECUTE FUNCTION public.compat_fill_organization();
CREATE TRIGGER compat_notifications_fill_org BEFORE INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.compat_fill_organization();

-- 6b. Old backend → new model.
CREATE FUNCTION public.compat_assign(p_project_id UUID, p_user_id UUID, p_role TEXT)
RETURNS VOID LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_org UUID;
BEGIN
  SELECT organization_id INTO v_org FROM projects WHERE id = p_project_id;
  IF v_org IS NULL THEN RETURN; END IF;

  -- A user created through the old backend has no organization until an
  -- admin puts them on a project; they then join that project's organization.
  UPDATE profiles SET organization_id = v_org, org_role = 'member'
  WHERE id = p_user_id AND organization_id IS NULL AND NOT is_platform_admin;

  -- The platform admin has no organization, so is never assigned.
  IF EXISTS (SELECT 1 FROM profiles WHERE id = p_user_id AND is_platform_admin) THEN RETURN; END IF;

  INSERT INTO project_assignments (organization_id, project_id, user_id, role)
  VALUES (v_org, p_project_id, p_user_id, p_role)
  ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role
    WHERE EXCLUDED.role = 'manager'; -- never demote a manager to engineer
END $$;

CREATE FUNCTION public.compat_sync_manager()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.manager_id IS NOT DISTINCT FROM OLD.manager_id THEN RETURN NULL; END IF;
    DELETE FROM project_assignments
    WHERE project_id = NEW.id AND user_id = OLD.manager_id AND role = 'manager';
    -- still listed as an agent: falls back to engineer
    IF EXISTS (SELECT 1 FROM project_agents WHERE project_id = NEW.id AND agent_id = OLD.manager_id) THEN
      PERFORM compat_assign(NEW.id, OLD.manager_id, 'engineer');
    END IF;
  END IF;
  IF NEW.manager_id IS NOT NULL THEN
    PERFORM compat_assign(NEW.id, NEW.manager_id, 'manager');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER compat_projects_sync_manager AFTER INSERT OR UPDATE OF manager_id ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.compat_sync_manager();

CREATE FUNCTION public.compat_sync_agent()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM compat_assign(NEW.project_id, NEW.agent_id, 'engineer');
  ELSE
    DELETE FROM project_assignments
    WHERE project_id = OLD.project_id AND user_id = OLD.agent_id AND role = 'engineer';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER compat_project_agents_sync AFTER INSERT OR DELETE ON public.project_agents
  FOR EACH ROW EXECUTE FUNCTION public.compat_sync_agent();

-- 6c. New model → old columns. This is what makes switching BACK safe:
--     the old backend always finds a current manager and agent list.
--     (The old model holds one manager per project: the longest-assigned.)
CREATE FUNCTION public.compat_sync_legacy()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_project UUID := COALESCE(NEW.project_id, OLD.project_id);
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.role = 'engineer' THEN
    DELETE FROM project_agents WHERE project_id = OLD.project_id AND agent_id = OLD.user_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.role = 'engineer' THEN
      INSERT INTO project_agents (project_id, agent_id) VALUES (NEW.project_id, NEW.user_id)
      ON CONFLICT DO NOTHING;
    ELSIF NEW.role = 'manager' THEN
      UPDATE profiles SET role = 'Manager' WHERE id = NEW.user_id AND role = 'Agent';
    END IF;
  END IF;

  UPDATE projects p
  SET manager_id = (SELECT pa.user_id FROM project_assignments pa
                    WHERE pa.project_id = v_project AND pa.role = 'manager'
                    ORDER BY pa.assigned_at, pa.id LIMIT 1)
  WHERE p.id = v_project
    AND (TG_OP <> 'INSERT' OR NEW.role = 'manager')
    AND (p.manager_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM project_assignments pa
          WHERE pa.project_id = v_project AND pa.user_id = p.manager_id AND pa.role = 'manager'));
  RETURN NULL;
END $$;
CREATE TRIGGER compat_assignments_sync_legacy AFTER INSERT OR UPDATE OR DELETE ON public.project_assignments
  FOR EACH ROW EXECUTE FUNCTION public.compat_sync_legacy();

REVOKE EXECUTE ON FUNCTION public.compat_fill_organization()     FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compat_assign(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compat_sync_manager()          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compat_sync_agent()            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compat_sync_legacy()           FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.compat_assign(UUID, UUID, TEXT) TO service_role;
