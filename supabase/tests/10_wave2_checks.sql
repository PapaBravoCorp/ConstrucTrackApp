-- Behaviour after Wave 2A. Any failed check aborts with a non-zero exit.
-- Runs inside a transaction that is rolled back, so it can be repeated.
BEGIN;
CREATE FUNCTION pg_temp.ok(cond BOOLEAN, label TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAILED: %', label; END IF;
  RAISE NOTICE 'ok - %', label;
END $$;
CREATE FUNCTION pg_temp.fails(stmt TEXT, code TEXT, label TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE v_state TEXT; v_msg TEXT;
BEGIN
  BEGIN EXECUTE stmt; EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE; v_msg := SQLERRM; END;
  IF v_state IS DISTINCT FROM code THEN
    RAISE EXCEPTION 'FAILED: % (expected %, got % %)', label, code, COALESCE(v_state,'success'), v_msg; END IF;
  RAISE NOTICE 'ok - % [%]', label, code;
END $$;
CREATE FUNCTION pg_temp.u(s TEXT) RETURNS UUID LANGUAGE sql AS $$ SELECT ('00000000-0000-0000-0000-000000000'||s)::uuid $$;
\set demo '''00000000-0000-4000-8000-000000000001'''

-- ---- Backfill ----
SELECT pg_temp.ok((SELECT is_platform_admin AND organization_id IS NULL FROM profiles WHERE email='owner@test'), 'oldest Admin is platform admin without an organization');
SELECT pg_temp.ok((SELECT org_role='org_admin' FROM profiles WHERE email='admin2@test'), 'other Admins become org admins');
SELECT pg_temp.ok((SELECT count(*)=0 FROM projects WHERE organization_id IS NULL), 'every project has an organization');
SELECT pg_temp.ok((SELECT count(*)=0 FROM milestones WHERE organization_id IS NULL), 'every milestone has an organization');
SELECT pg_temp.ok((SELECT count(*)=5 FROM project_assignments), 'managers and agents became assignments, one role each');
SELECT pg_temp.ok((SELECT role='manager' FROM project_assignments WHERE project_id=pg_temp.u('d01') AND user_id=pg_temp.u('0b1')), 'manager also listed as agent stays manager');

-- ---- Extra people: director, viewer, second manager, and a second organization ----
INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES
 (pg_temp.u('0f1'),'director@test','{"name":"Director"}'), (pg_temp.u('0f2'),'viewer@test','{"name":"Viewer"}'),
 (pg_temp.u('0f3'),'otheradmin@test','{"name":"Other Admin"}'), (pg_temp.u('0f4'),'othermgr@test','{"name":"Other Manager"}'),
 (pg_temp.u('0f5'),'unassigned@test','{"name":"Unassigned"}');
INSERT INTO organizations (id,name) VALUES ('00000000-0000-4000-8000-000000000002','Other Builder');
UPDATE profiles SET organization_id=:demo, org_role='director' WHERE email='director@test';
UPDATE profiles SET organization_id=:demo, org_role='member'   WHERE email IN ('viewer@test','unassigned@test');
UPDATE profiles SET organization_id='00000000-0000-4000-8000-000000000002', org_role='org_admin' WHERE email='otheradmin@test';
UPDATE profiles SET organization_id='00000000-0000-4000-8000-000000000002', org_role='member'    WHERE email='othermgr@test';
INSERT INTO projects (id,name,address,type,start_date,end_date,client,organization_id) VALUES
 (pg_temp.u('d99'),'Other project','Mumbai','Commercial','2026-01-01','2026-12-31','X','00000000-0000-4000-8000-000000000002');
INSERT INTO project_assignments (organization_id,project_id,user_id,role) VALUES
 (:demo,pg_temp.u('d01'),pg_temp.u('0f2'),'viewer'),
 ('00000000-0000-4000-8000-000000000002',pg_temp.u('d99'),pg_temp.u('0f4'),'manager');

-- ---- Permission matrix (ROLE_MODEL.md section 3), every role x capability on P1 ----
CREATE TEMP TABLE expected(email TEXT, caps TEXT[]);
INSERT INTO expected VALUES
 ('owner@test',      '{}'),
 ('admin2@test',     '{org.activity.view,org.templates.manage,org.users.manage,project.create,project.delete,project.edit,project.team.manage,project.view.full,update.review}'),
 ('director@test',   '{org.activity.view,project.view.full,update.review}'),
 ('m1@test',         '{project.edit,project.team.manage,project.view.full,update.review,update.submit}'),
 ('a1@test',         '{project.view.full,update.submit}'),
 ('viewer@test',     '{project.view.filtered}'),
 ('m2@test',         '{}'),   -- manager of another project
 ('unassigned@test', '{}'),
 ('otheradmin@test', '{}'),   -- org admin of another organization
 ('othermgr@test',   '{}');
SELECT pg_temp.ok(project_capabilities(p.id, pg_temp.u('d01')) = e.caps, 'matrix on P1: '||e.email)
FROM expected e JOIN profiles p USING (email) ORDER BY e.email;
SELECT pg_temp.ok(org_capabilities(pg_temp.u('0a1')) = '{platform.orgs.manage,platform.stats.view,platform.templates.manage}', 'platform admin: platform capabilities only');
SELECT pg_temp.ok(org_capabilities(pg_temp.u('0b1')) = '{}', 'member: no organization-wide capabilities');

-- ---- Organization isolation, enforced by the database itself ----
SELECT pg_temp.fails(format('INSERT INTO project_assignments (organization_id,project_id,user_id,role) VALUES (%L,%L,%L,''viewer'')', '00000000-0000-4000-8000-000000000001', pg_temp.u('d01'), pg_temp.u('0f4')), '23503', 'cannot assign another organization''s user to a project');
SELECT pg_temp.fails(format('INSERT INTO project_assignments (organization_id,project_id,user_id,role) VALUES (%L,%L,%L,''viewer'')', '00000000-0000-4000-8000-000000000002', pg_temp.u('d01'), pg_temp.u('0f4')), '23503', 'cannot mislabel the organization to get around it');
SELECT pg_temp.fails(format('UPDATE profiles SET organization_id=%L WHERE id=%L', '00000000-0000-4000-8000-000000000002', pg_temp.u('0b1')), '23503', 'cannot move an assigned user to another organization');
SELECT pg_temp.fails(format('UPDATE profiles SET organization_id=%L, org_role=''member'' WHERE id=%L', '00000000-0000-4000-8000-000000000001', pg_temp.u('0a1')), '23514', 'platform admin cannot belong to an organization');

-- ---- Workflow v2 ----
CREATE TEMP TABLE t(id UUID);
SELECT pg_temp.fails(format('SELECT submit_milestone_update_v2(%L,%L,30,NULL,NULL,NULL,NULL)', pg_temp.u('e11'), pg_temp.u('0f2')), 'P0003', 'viewer cannot submit');
SELECT pg_temp.fails(format('SELECT submit_milestone_update_v2(%L,%L,30,NULL,NULL,NULL,NULL)', pg_temp.u('e11'), pg_temp.u('0f4')), 'P0003', 'other organization cannot submit');
SELECT pg_temp.fails(format('SELECT submit_milestone_update_v2(%L,%L,130,NULL,NULL,NULL,NULL)', pg_temp.u('e11'), pg_temp.u('0c1')), '22023', 'percent above 100 refused');
INSERT INTO t SELECT submit_milestone_update_v2(pg_temp.u('e11'), pg_temp.u('0c1'), 30, 'v2', NULL, NULL, NULL);
SELECT pg_temp.ok((SELECT count(*)=1 FROM notifications WHERE type='update_pending' AND user_id=pg_temp.u('0b1')), 'project manager notified of submission');
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''approved'',NULL,NULL,2)', (SELECT id FROM t), who), 'P0003', label)
FROM (VALUES (pg_temp.u('0c1'),'engineer cannot approve'), (pg_temp.u('0f2'),'viewer cannot approve'), (pg_temp.u('0b2'),'manager of another project cannot approve'),
             (pg_temp.u('0f3'),'org admin of another organization cannot approve'), (pg_temp.u('0a1'),'platform admin cannot approve')) x(who,label);
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''approved'',NULL,NULL,1)', (SELECT id FROM t), pg_temp.u('0b1')), 'PR003', 'stale version refused');
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''approved'')', (SELECT id FROM t), pg_temp.u('0b1')), 'PR003', 'missing version refused');
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''changes_requested'','' '')', (SELECT id FROM t), pg_temp.u('0b1')), 'PR004', 'reason required for changes');
SELECT review_milestone_update_v2((SELECT id FROM t), pg_temp.u('0f1'), 'approved', 'fine', NULL, 2);
SELECT pg_temp.ok((SELECT percent_done=30 AND version_number=3 FROM milestones WHERE id=pg_temp.u('e11')), 'director approved: milestone at 30%');
SELECT pg_temp.ok((SELECT percent_done=12 FROM projects WHERE id=pg_temp.u('d01')), 'project progress recalculated (30% x weight 40)');
SELECT pg_temp.ok((SELECT count(*)=1 FROM notifications WHERE type='update_approved' AND user_id=pg_temp.u('0c1')), 'engineer notified of approval');
SELECT review_milestone_update_v2((SELECT id FROM t), pg_temp.u('0f1'), 'approved', 'fine', NULL, 2);
SELECT pg_temp.ok((SELECT version_number=3 FROM milestones WHERE id=pg_temp.u('e11')), 'repeated approve changes nothing');
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''rejected'')', (SELECT id FROM t), pg_temp.u('0b1')), 'PR002', 'processed update cannot be re-decided');

TRUNCATE t; INSERT INTO t SELECT submit_milestone_update_v2(pg_temp.u('e12'), pg_temp.u('0b1'), 10, NULL, NULL, NULL, NULL);
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''approved'',NULL,NULL,1)', (SELECT id FROM t), pg_temp.u('0b1')), 'P0006', 'manager cannot approve own submission');
SELECT review_milestone_update_v2((SELECT id FROM t), pg_temp.u('0a2'), 'rework_required', 'redo', 'work_incomplete');
SELECT pg_temp.ok((SELECT review_status='rework_required' AND rejection_reason='redo' FROM milestone_updates WHERE id=(SELECT id FROM t)), 'org admin required rework');

-- S-3: project without a manager
TRUNCATE t; INSERT INTO t SELECT submit_milestone_update_v2(pg_temp.u('e31'), pg_temp.u('0c2'), 10, NULL, NULL, NULL, NULL);
SELECT pg_temp.fails(format('SELECT review_milestone_update_v2(%L,%L,''approved'',NULL,NULL,1)', (SELECT id FROM t), pg_temp.u('0c1')), 'P0003', 'S-3: project without a manager is not open to everyone');

-- Known defect D-1 (fixed in Wave 4): flips to a failure here once fixed.
SELECT pg_temp.fails(format('SELECT submit_milestone_update_v2(%L,%L,20,NULL,NULL,NULL,NULL)', pg_temp.u('e31'), pg_temp.u('0c2')), 'P0001', 'KNOWN D-1: second submission while one is pending still fails');

-- ---- Suspension and deactivation ----
UPDATE organizations SET status='suspended' WHERE id=:demo;
SELECT pg_temp.ok(project_capabilities(pg_temp.u('0b1'),pg_temp.u('d01'))='{}' AND org_capabilities(pg_temp.u('0a2'))='{}', 'suspended organization has no access');
UPDATE organizations SET status='active' WHERE id=:demo;
UPDATE profiles SET is_active=false WHERE id=pg_temp.u('0b1');
SELECT pg_temp.ok(project_capabilities(pg_temp.u('0b1'),pg_temp.u('d01'))='{}', 'deactivated user has no access');
UPDATE profiles SET is_active=true WHERE id=pg_temp.u('0b1');

-- ---- Old backend still works, and is mirrored into the new model ----
INSERT INTO projects (id,name,address,type,start_date,end_date,client,manager_id,created_by) VALUES
 (pg_temp.u('d04'),'P4 old backend','Pune','Residential','2026-01-01','2026-12-31','C',pg_temp.u('0b1'),pg_temp.u('0a1'));
INSERT INTO project_agents (project_id,agent_id) VALUES (pg_temp.u('d04'),pg_temp.u('0c1'));
INSERT INTO milestones (id,project_id,name,weight) VALUES (pg_temp.u('e41'),pg_temp.u('d04'),'M1',100);
SELECT pg_temp.ok((SELECT organization_id=:demo FROM projects WHERE id=pg_temp.u('d04')) AND (SELECT organization_id=:demo FROM milestones WHERE id=pg_temp.u('e41')), 'old backend rows get an organization');
SELECT pg_temp.ok((SELECT string_agg(role,',' ORDER BY role)='engineer,manager' FROM project_assignments WHERE project_id=pg_temp.u('d04')), 'old backend team appears as assignments');
UPDATE projects SET manager_id=pg_temp.u('0b2') WHERE id=pg_temp.u('d04');
DELETE FROM project_agents WHERE project_id=pg_temp.u('d04');
INSERT INTO project_agents (project_id,agent_id) VALUES (pg_temp.u('d04'),pg_temp.u('0c2'));
SELECT pg_temp.ok((SELECT array_agg(user_id||':'||role ORDER BY role)=ARRAY[pg_temp.u('0c2')||':engineer',pg_temp.u('0b2')||':manager'] FROM project_assignments WHERE project_id=pg_temp.u('d04')), 'old backend team change is mirrored');
SELECT submit_milestone_update(pg_temp.u('e41'),pg_temp.u('0c2'),15,NULL,'{}',NULL,NULL);
SELECT approve_milestone_update((SELECT id FROM milestone_updates WHERE milestone_id=pg_temp.u('e41')),pg_temp.u('0b2'),NULL,1);
SELECT pg_temp.ok((SELECT percent_done=15 FROM milestones WHERE id=pg_temp.u('e41')), 'old submit and approve functions still work');
INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES (pg_temp.u('0f6'),'new@test','{"name":"New"}');
INSERT INTO project_agents (project_id,agent_id) VALUES (pg_temp.u('d04'),pg_temp.u('0f6'));
SELECT pg_temp.ok((SELECT organization_id=:demo AND org_role='member' FROM profiles WHERE id=pg_temp.u('0f6')), 'user created through the old backend joins the organization on first assignment');

-- ---- New model is mirrored back, so switching back is safe ----
INSERT INTO project_assignments (organization_id,project_id,user_id,role) VALUES
 (:demo,pg_temp.u('d03'),pg_temp.u('0f5'),'manager'), (:demo,pg_temp.u('d03'),pg_temp.u('0c1'),'engineer'), (:demo,pg_temp.u('d03'),pg_temp.u('0f2'),'viewer');
SELECT pg_temp.ok((SELECT manager_id=pg_temp.u('0f5') FROM projects WHERE id=pg_temp.u('d03')), 'new manager appears in projects.manager_id');
SELECT pg_temp.ok((SELECT role='Manager' FROM profiles WHERE id=pg_temp.u('0f5')), 'new manager can use the old manager screens');
SELECT pg_temp.ok((SELECT count(*)=2 AND bool_and(agent_id IN (pg_temp.u('0c1'),pg_temp.u('0c2'))) FROM project_agents WHERE project_id=pg_temp.u('d03')), 'new engineer appears in project_agents, viewer does not');
UPDATE project_assignments SET role='viewer' WHERE project_id=pg_temp.u('d03') AND user_id=pg_temp.u('0c1');
DELETE FROM project_assignments WHERE project_id=pg_temp.u('d03') AND user_id=pg_temp.u('0f5');
SELECT pg_temp.ok((SELECT manager_id IS NULL FROM projects WHERE id=pg_temp.u('d03')) AND NOT EXISTS (SELECT 1 FROM project_agents WHERE project_id=pg_temp.u('d03') AND agent_id=pg_temp.u('0c1')), 'demotion and removal are mirrored back');

-- ---- S-4 and direct access ----
INSERT INTO auth.users (id,email,raw_user_meta_data) VALUES (pg_temp.u('0f7'),'attacker@test','{"name":"X","role":"Admin","org_role":"org_admin","is_platform_admin":true}');
SELECT pg_temp.ok((SELECT role='Agent' AND organization_id IS NULL AND NOT is_platform_admin FROM profiles WHERE id=pg_temp.u('0f7')), 'S-4: sign-up metadata cannot grant a role');
SELECT pg_temp.ok(NOT has_function_privilege(r, p.oid, 'EXECUTE'), format('%s cannot call %s', r, p.proname))
FROM pg_proc p, unnest(ARRAY['anon','authenticated']) r
WHERE p.pronamespace='public'::regnamespace AND (p.proname LIKE '%\_v2' OR p.proname LIKE 'compat\_%' OR p.proname LIKE '%\_capabilities');
SELECT pg_temp.ok(NOT has_table_privilege(r,'role_capabilities','SELECT,INSERT,UPDATE,DELETE'), r||' cannot touch role_capabilities') FROM unnest(ARRAY['anon','authenticated']) r;
SELECT pg_temp.ok(NOT has_column_privilege('authenticated','profiles',c,'UPDATE'), 'users cannot edit their own '||c) FROM unnest(ARRAY['org_role','organization_id','is_platform_admin']) c;
SET LOCAL ROLE service_role;
SELECT pg_temp.ok('update.submit' = ANY(project_capabilities(pg_temp.u('0c1'),pg_temp.u('d01'))), 'service_role can resolve capabilities');
RESET ROLE;
ROLLBACK;
