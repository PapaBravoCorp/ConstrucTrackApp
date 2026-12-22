-- Data shaped like the live project before Wave 2 (names invented).
-- u1 owner/Admin, u2 second Admin, m1/m2 Managers, a1/a2 Agents
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
 ('00000000-0000-0000-0000-0000000000a1','owner@test',  '{"name":"Owner","role":"Admin"}'),
 ('00000000-0000-0000-0000-0000000000a2','admin2@test', '{"name":"Admin Two","role":"Admin"}'),
 ('00000000-0000-0000-0000-0000000000b1','m1@test',     '{"name":"Manager One","role":"Manager"}'),
 ('00000000-0000-0000-0000-0000000000b2','m2@test',     '{"name":"Manager Two","role":"Manager"}'),
 ('00000000-0000-0000-0000-0000000000c1','a1@test',     '{"name":"Agent One","role":"Agent"}'),
 ('00000000-0000-0000-0000-0000000000c2','a2@test',     '{"name":"Agent Two","role":"Agent"}');
UPDATE profiles SET created_at = now() - interval '1 year' WHERE email = 'owner@test';
INSERT INTO projects (id,name,address,type,start_date,end_date,client,manager_id,created_by) VALUES
 ('00000000-0000-0000-0000-000000000d01','P1','Pune','Residential','2026-01-01','2026-12-31','C','00000000-0000-0000-0000-0000000000b1','00000000-0000-0000-0000-0000000000a1'),
 ('00000000-0000-0000-0000-000000000d02','P2','Pune','Residential','2026-01-01','2026-12-31','C','00000000-0000-0000-0000-0000000000b2','00000000-0000-0000-0000-0000000000a1'),
 ('00000000-0000-0000-0000-000000000d03','P3 no manager','Pune','Commercial','2026-01-01','2026-12-31','C',NULL,'00000000-0000-0000-0000-0000000000a1');
INSERT INTO project_agents (project_id, agent_id) VALUES
 ('00000000-0000-0000-0000-000000000d01','00000000-0000-0000-0000-0000000000c1'),
 ('00000000-0000-0000-0000-000000000d01','00000000-0000-0000-0000-0000000000b1'), -- manager also listed as agent (as on live)
 ('00000000-0000-0000-0000-000000000d02','00000000-0000-0000-0000-0000000000c2'),
 ('00000000-0000-0000-0000-000000000d03','00000000-0000-0000-0000-0000000000c2');
INSERT INTO milestones (id,project_id,name,weight,sort_order,status) VALUES
 ('00000000-0000-0000-0000-000000000e11','00000000-0000-0000-0000-000000000d01','M1',40,0,'In Progress'),
 ('00000000-0000-0000-0000-000000000e12','00000000-0000-0000-0000-000000000d01','M2',60,1,'Pending'),
 ('00000000-0000-0000-0000-000000000e21','00000000-0000-0000-0000-000000000d02','M1',100,0,'In Progress'),
 ('00000000-0000-0000-0000-000000000e31','00000000-0000-0000-0000-000000000d03','M1',100,0,'In Progress');
INSERT INTO activity_log (user_id, action, entity_type) VALUES ('00000000-0000-0000-0000-0000000000a1','created','project');
-- One real pass through the old workflow, so history and activity rows exist.
SELECT submit_milestone_update('00000000-0000-0000-0000-000000000e11','00000000-0000-0000-0000-0000000000c1',20,'old flow','{}',NULL,NULL);
SELECT approve_milestone_update((SELECT id FROM milestone_updates LIMIT 1),'00000000-0000-0000-0000-0000000000b1','ok',1);
