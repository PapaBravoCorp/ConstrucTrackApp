/** End-to-end tests of server-v2. Run through supabase/tests/api/run.sh. */
import nodeAssert from "node:assert/strict";
import { sentResets, sql, startGateway } from "./gateway.ts";
import { createApp } from "../../functions/server-v2/app.ts";

// deno-lint-ignore no-explicit-any
const assertEquals = (actual: any, expected: any, message?: string) => nodeAssert.deepStrictEqual(actual, expected, `${message ?? "not equal"}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const assert = (ok: unknown, message?: string) => nodeAssert.ok(ok, message);

const PORT = 54999;
const BASE = `http://localhost:${PORT}`;
Deno.env.set("SUPABASE_URL", BASE);
Deno.env.set("APP_URL", "https://app.test");
const app = createApp();

const id = (s: string) => `00000000-0000-0000-0000-${s.padStart(12, "0")}`;
const DEMO = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const NOWHERE = id("dead");
const P1 = id("d01"), P2 = id("d02"), P3 = id("d03"), P9 = id("d99");
const M11 = id("e11"), M12 = id("e12"), M21 = id("e21"), M31 = id("e31");
const who = {
  platform: id("a1"), orgAdmin: id("a2"), director: id("f1"), manager: id("b1"), engineer: id("c1"), viewer: id("f2"),
  otherManager: id("b2"), otherEngineer: id("c2"), unassigned: id("f5"),
  foreignAdmin: id("f3"), foreignManager: id("f4"), noOrg: id("f7"), inactive: id("f8"),
};
type Who = keyof typeof who;

// deno-lint-ignore no-explicit-any
type Result = { status: number; body: any; raw: string; headers: Headers };
async function call(as: Who | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
  const res = await app.request(`/server-v2${path}`, {
    method, headers: { ...(as && { Authorization: `Bearer token-${who[as]}` }), ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, body: raw ? JSON.parse(raw) : null, raw, headers: res.headers };
}
const photo = (m: string, name: string, org = DEMO, p = P1) => `${BASE}/storage/v1/object/public/site-photos/${org}/${p}/${m}/${name}`;
const clearLimits = () => sql`TRUNCATE rate_limits`;

async function seed() {
  const add = (u: Who, name: string, org: string | null, role: string | null) => sql`
    WITH a AS (INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (${who[u]}, ${u + "@test"}, ${sql.json({ name })})) SELECT 1`
    .then(() => sql`UPDATE profiles SET organization_id = ${org}, org_role = ${role} WHERE id = ${who[u]}`);
  await sql`INSERT INTO organizations (id, name) VALUES (${OTHER}, 'Other Builder')`;
  await add("director", "Director", DEMO, "director");
  await add("viewer", "Viewer", DEMO, "member");
  await add("unassigned", "Unassigned", DEMO, "member");
  await add("inactive", "Inactive", DEMO, "org_admin");
  await sql`UPDATE profiles SET is_active = false WHERE id = ${who.inactive}`;
  await add("foreignAdmin", "Foreign Admin", OTHER, "org_admin");
  await add("foreignManager", "Foreign Manager", OTHER, "member");
  await add("noOrg", "Nobody", null, null);
  await sql`INSERT INTO projects (id,name,address,type,start_date,end_date,client,organization_id) VALUES (${P9},'Foreign project','X','Commercial','2026-01-01','2026-12-31','X',${OTHER})`;
  await sql`INSERT INTO project_assignments (organization_id, project_id, user_id, role) VALUES (${DEMO},${P1},${who.viewer},'viewer'), (${OTHER},${P9},${who.foreignManager},'manager')`;
}

Deno.test({ name: "server-v2", sanitizeOps: false, sanitizeResources: false }, async (t) => {
  const gateway = startGateway(PORT);
  await seed();

  await t.step("sign-in and account state", async () => {
    assertEquals((await call(null, "GET", "/health")).status, 200);
    assertEquals((await call(null, "GET", "/api/me")).status, 401);
    assertEquals((await call(null, "GET", "/api/me", undefined, { Authorization: "Bearer forged" })).status, 401);
    assertEquals((await call("noOrg", "GET", "/api/me")).status, 403);
    assertEquals((await call("inactive", "GET", "/api/me")).status, 403);
    assertEquals((await call("manager", "GET", "/api/nothing-here")).status, 404);
  });

  await t.step("every /api route refuses a request without a session", async () => {
    const routes = app.routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/server-v2/api"));
    assert(routes.length > 30, `only ${routes.length} routes found`);
    for (const r of routes) {
      const path = r.path.replace(/:action\{[^}]+\}/, "approve").replace(/:\w+/g, P1);
      const res = await app.request(path, { method: r.method });
      assertEquals(res.status, 401, `${r.method} ${r.path}`);
      await res.body?.cancel();
    }
  });

  await t.step("GET /me", async () => {
    const m = (await call("manager", "GET", "/api/me")).body.data;
    assertEquals([m.org_role, m.organization.id, m.is_platform_admin, m.capabilities], ["member", DEMO, false, []]);
    assertEquals(m.project_roles, [{ project_id: P1, role: "manager" }]);
    const p = (await call("platform", "GET", "/api/me")).body.data;
    assertEquals([p.is_platform_admin, p.organization, p.org_role], [true, null, null]);
  });

  // An update waiting for review on P1, with text a viewer must never see
  const submit = (as: Who, m: string, percentDone: number, extra = {}) => call(as, "POST", `/api/milestones/${m}/update`, { percentDone, ...extra });
  const first = await submit("engineer", M11, 40, { note: "SECRET-note", photoUrls: [photo(M11, "SECRET-pending.jpg")], latitude: 18.5, longitude: 73.8 });
  assertEquals(first.status, 201, first.raw);
  const pending = first.body.data.id;

  await t.step("permission matrix over HTTP (ROLE_MODEL.md section 3)", async () => {
    // Valid requests for "yes" would change data, so writes use a body that
    // fails validation AFTER the permission check: 400 = allowed to try.
    const columns: Who[] = ["platform", "orgAdmin", "director", "manager", "engineer", "viewer", "unassigned", "otherManager"];
    const no = 403, hid = 404, ok = 200, tried = 400;
    const matrix: [string, string, unknown, number[]][] = [
      ["GET", "/api/platform/organizations", undefined,            [ok, no, no, no, no, no, no, no]],
      ["POST", "/api/platform/organizations", {},                  [tried, no, no, no, no, no, no, no]],
      ["PUT", `/api/platform/organizations/${DEMO}`, {},           [tried, no, no, no, no, no, no, no]],
      ["GET", `/api/platform/organizations/${DEMO}/admins`, undefined, [ok, no, no, no, no, no, no, no]],
      ["POST", `/api/platform/organizations/${DEMO}/admins`, {},   [tried, no, no, no, no, no, no, no]],
      ["POST", "/api/templates", {},                               [tried, tried, no, no, no, no, no, no]],
      ["GET", "/api/users", undefined,                             [no, ok, no, no, no, no, no, no]],
      ["POST", "/api/users", {},                                   [no, tried, no, no, no, no, no, no]],
      ["PUT", `/api/users/${who.engineer}`, {},                    [no, tried, no, no, no, no, no, no]],
      ["GET", "/api/activity", undefined,                          [no, ok, ok, no, no, no, no, no]],
      ["POST", "/api/projects", {},                                [no, tried, no, no, no, no, no, no]],
      ["GET", `/api/projects/${P1}`, undefined,                    [no, ok, ok, ok, ok, ok, hid, hid]],
      ["GET", `/api/milestones/${P1}`, undefined,                  [no, ok, ok, ok, ok, ok, hid, hid]],
      ["GET", `/api/projects/${P1}/activity`, undefined,           [no, ok, ok, ok, ok, no, hid, hid]],
      ["GET", `/api/projects/${P1}/assignable`, undefined,         [no, ok, no, ok, no, no, hid, hid]],
      ["PUT", `/api/projects/${P1}`, {},                           [no, tried, no, tried, no, no, hid, hid]],
      ["PUT", `/api/projects/${P1}/team`, {},                      [no, tried, no, tried, no, no, hid, hid]],
      ["PUT", `/api/milestones/${M11}/status`, { status: "Archived" }, [no, tried, no, tried, no, no, hid, hid]],
      ["POST", `/api/milestones/${M11}/update`, {},                [no, no, no, tried, tried, no, hid, hid]],
      ["POST", `/api/milestones/updates/${pending}/approve`, {},   [no, tried, tried, tried, no, no, hid, hid]],
      ["POST", `/api/milestones/updates/${pending}/reject`, { rejectionReason: 5 }, [no, tried, tried, tried, no, no, hid, hid]],
      ["POST", `/api/milestones/updates/${pending}/changes-requested`, {}, [no, tried, tried, tried, no, no, hid, hid]],
      ["POST", `/api/milestones/updates/${pending}/rework-required`, {}, [no, tried, tried, tried, no, no, hid, hid]],
    ];
    for (const [method, path, body, expected] of matrix) {
      for (const [i, as] of columns.entries()) {
        const r = await call(as, method, path, body);
        assertEquals(r.status, expected[i], `${as}: ${method} ${path} -> ${r.raw}`);
      }
    }
    // Delete is irreversible, so only the refusals are checked here.
    for (const as of ["platform", "director", "manager", "engineer", "viewer"] as Who[]) assertEquals((await call(as, "DELETE", `/api/projects/${P1}`)).status, 403, as);
    for (const as of ["unassigned", "otherManager"] as Who[]) assertEquals((await call(as, "DELETE", `/api/projects/${P1}`)).status, 404, as);
    await clearLimits();
  });

  await t.step("another organization sees nothing, on every route that takes an ID", async () => {
    const [demoTemplate] = await sql`INSERT INTO templates (name, project_type, phases, organization_id) VALUES ('Demo only','Residential','[]',${DEMO}) RETURNING id`;
    const attempts: [string, string, string, unknown?][] = [
      ["GET", "/api/projects/:id", `/api/projects/${P1}`],
      ["PUT", "/api/projects/:id", `/api/projects/${P1}`, { name: "Hacked" }],
      ["DELETE", "/api/projects/:id", `/api/projects/${P2}`],
      ["GET", "/api/projects/:id/activity", `/api/projects/${P1}/activity`],
      ["GET", "/api/projects/:id/assignable", `/api/projects/${P1}/assignable`],
      ["PUT", "/api/projects/:id/team", `/api/projects/${P1}/team`, { team: [{ userId: who.foreignAdmin, role: "manager" }] }],
      ["GET", "/api/milestones/:projectId", `/api/milestones/${P1}`],
      ["POST", "/api/milestones/:milestoneId/update", `/api/milestones/${M12}/update`, { percentDone: 50 }],
      ["PUT", "/api/milestones/:milestoneId/status", `/api/milestones/${M12}/status`, { status: "In Progress" }],
      ["POST", "/api/milestones/updates/:updateId/:action{approve|reject|changes-requested|rework-required}", `/api/milestones/updates/${pending}/approve`, { expectedVersion: 2 }],
      ["PUT", "/api/users/:id", `/api/users/${who.engineer}`, { isActive: false }],
      ["DELETE", "/api/users/:id", `/api/users/${who.unassigned}`],
      ["GET", "/api/templates/:id", `/api/templates/${demoTemplate.id}`],
      ["PUT", "/api/templates/:id", `/api/templates/${demoTemplate.id}`, { name: "Hacked" }],
      ["DELETE", "/api/templates/:id", `/api/templates/${demoTemplate.id}`],
    ];
    for (const as of ["foreignAdmin", "foreignManager"] as Who[]) {
      for (const [method, , path, body] of attempts) {
        const r = await call(as, method, path, body);
        const memberLacksRight = as === "foreignManager" && /users|templates/.test(path);
        assert(r.status === 404 || (memberLacksRight && r.status === 403), `${as}: ${method} ${path} -> ${r.status} ${r.raw}`);
      }
    }
    // Fails when a new route with an ID is added but not listed above.
    const listed = new Set(attempts.map(([m, route]) => `${m} /server-v2${route}`));
    const elsewhere = new Set(["PUT /server-v2/api/notifications/:id/read", "PUT /server-v2/api/platform/organizations/:id", "GET /server-v2/api/platform/organizations/:id/admins", "POST /server-v2/api/platform/organizations/:id/admins"]);
    for (const r of app.routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/server-v2/api") && r.path.includes(":"))) {
      const key = `${r.method} ${r.path}`;
      assert(listed.has(key) || elsewhere.has(key), `no isolation test for ${key}`);
    }
    // Lists and logs
    await sql`INSERT INTO activity_log (organization_id, user_id, action, entity_type, details) VALUES (${DEMO}, ${who.manager}, 'updated', 'project', '{"name":"SECRET-log"}')`;
    assert((await call("director", "GET", "/api/activity")).raw.includes("SECRET-log"), "the organization itself sees its log");
    assertEquals((await call("foreignAdmin", "GET", "/api/projects")).body.data.map((p: { id: string }) => p.id), [P9]);
    for (const path of ["/api/projects", "/api/users", "/api/activity", "/api/templates", "/api/projects/review-queue", "/api/projects/manager/dashboard"]) {
      const { raw, status } = await call("foreignAdmin", "GET", path);
      assertEquals(status, 200);
      for (const secret of [P1, P2, M11, who.engineer, "Demo only", "Agent One", "SECRET"]) assert(!raw.includes(secret), `${path} leaks ${secret}`);
    }
    const [unchanged] = await sql`SELECT name FROM projects WHERE id = ${P1}`;
    assertEquals(unchanged.name, "P1");
  });

  await t.step("each person's project list holds only their own projects", async () => {
    const expected: [Who, string[]][] = [["orgAdmin", [P1, P2, P3]], ["director", [P1, P2, P3]], ["manager", [P1]], ["engineer", [P1]], ["viewer", [P1]],
      ["otherManager", [P2]], ["otherEngineer", [P2, P3]], ["unassigned", []], ["foreignManager", [P9]]];
    for (const [as, ids] of expected) assertEquals((await call(as, "GET", "/api/projects")).body.data.map((p: { id: string }) => p.id).sort(), ids, as);
    assertEquals((await call("platform", "GET", "/api/projects")).status, 403);
  });

  await t.step("viewer sees approved progress only (R-5)", async () => {
    // One approved update with a photo, one rejected with a reason
    await sql`UPDATE milestone_updates SET photo_urls = ARRAY['http://x/approved.jpg'] WHERE milestone_id = ${M11} AND review_status = 'approved'`;
    const redo = (await submit("engineer", M12, 10, { note: "SECRET-note-2" })).body.data.id;
    assertEquals((await call("manager", "POST", `/api/milestones/updates/${redo}/rework-required`, { reason: "SECRET-reason", category: "safety_concern" })).status, 200);
    await sql`UPDATE milestones SET status = 'Rejected' WHERE id = ${M12}`;

    for (const path of [`/api/projects/${P1}`, `/api/milestones/${P1}`, "/api/projects"]) {
      const { raw, status } = await call("viewer", "GET", path);
      assertEquals(status, 200);
      for (const s of ["SECRET", "@test", "pending", "rework", "Rejected", "rejection", "approval_notes", "agent_id", "latitude", "version_number", "created_by"]) {
        assert(!raw.includes(s), `${path} shows a viewer "${s}": ${raw}`);
      }
    }
    const seen = (await call("viewer", "GET", `/api/projects/${P1}`)).body.data;
    assertEquals(seen.milestones[0].updates.length, 1);
    assertEquals(seen.milestones[0].thumbnail_url, "http://x/approved.jpg", "not the unapproved photo");
    assertEquals(seen.milestones[1].status, "In Progress", "a rejection is not revealed");
    assertEquals(seen.capabilities, ["project.view.filtered"]);
    // Every status: reviews stay internal, stopped work is not passed off as progress
    const shown = {
      "Pending": "Pending", "In Progress": "In Progress", "Under Review": "In Progress", "Rejected": "In Progress",
      "Reopened": "In Progress", "Blocked": "On Hold", "Completed": "Completed", "Cancelled": "Cancelled",
    };
    for (const [real, expected] of Object.entries(shown)) {
      await sql`UPDATE milestones SET status = ${real}::milestone_status_enum, due_date = '2020-01-01' WHERE id = ${M12}`;
      for (const path of [`/api/projects/${P1}`, `/api/milestones/${P1}`]) {
        const { raw, body } = await call("viewer", "GET", path);
        const m = (body.data.milestones ?? body.data).find((x: { id: string }) => x.id === M12);
        assertEquals(m.status, expected, `${path}: ${real}`);
        assertEquals(m.schedule_status, ["Completed", "Cancelled"].includes(real) ? "ON_TRACK" : "DELAYED", `${real}: a late milestone`);
        assert(!raw.includes("Blocked"), path);
      }
    }
    await sql`UPDATE milestones SET due_date = NULL WHERE id = ${M12}`;
    // The team does see all of it
    const team = await call("engineer", "GET", `/api/projects/${P1}`);
    for (const s of ["SECRET-note", "SECRET-reason", "SECRET-pending"]) assert(team.raw.includes(s), s);
    assertEquals(team.body.data.manager_id, who.manager);
    assertEquals(team.body.data.agents.map((a: { agent_id: string }) => a.agent_id), [who.engineer]);
    await sql`UPDATE milestones SET status = 'In Progress' WHERE id = ${M12}`;
    await clearLimits();
  });

  await t.step("submit and review", async () => {
    const queue = (as: Who) => call(as, "GET", "/api/projects/review-queue").then((r) => r.body.data.map((u: { updateId: string }) => u.updateId));
    assertEquals(await queue("manager"), [pending]);
    assertEquals(await queue("director"), [pending]);
    assertEquals(await queue("otherManager"), []);
    assertEquals(await queue("engineer"), []);
    const dash = (await call("manager", "GET", "/api/projects/manager/dashboard")).body.data;
    assertEquals([dash.totalCount, dash.items[0].id, dash.items[0].pendingApprovals, dash.items[0].completionPercent], [1, P1, 1, 8]);

    const approve = (as: Who, u: string, expectedVersion: number) => call(as, "POST", `/api/milestones/updates/${u}/approve`, { expectedVersion, approvalNotes: "good" });
    assertEquals((await approve("manager", pending, 1)).status, 409, "stale version");
    assertEquals((await approve("director", pending, 2)).status, 200);
    assertEquals((await approve("director", pending, 2)).status, 200, "a repeated click is harmless");
    assertEquals((await call("manager", "POST", `/api/milestones/updates/${pending}/reject`, {})).status, 400, "already decided");
    const p = (await call("manager", "GET", `/api/projects/${P1}`)).body.data;
    assertEquals([p.percent_done, p.milestones[0].percent_done, p.milestones[0].version_number], [16, 40, 3]);

    const own = (await submit("manager", M11, 50)).body.data.id;
    assertEquals((await approve("manager", own, 3)).status, 403, "own submission");
    assertEquals((await approve("orgAdmin", own, 3)).status, 200);

    assertEquals((await submit("engineer", M11, 10)).status, 400, "progress cannot go backwards");
    for (const bad of [-1, 101, 5.5, "50", null]) assertEquals((await submit("engineer", M11, bad as number)).status, 400, `percent ${bad}`);
    for (const url of ["https://evil.test/x.jpg", photo(M12, "x.jpg"), photo(M11, "../x.jpg"), photo(M11, "x.jpg", OTHER), 5]) {
      assertEquals((await submit("engineer", M11, 60, { photoUrls: [url] })).status, 400, `photo ${url}`);
    }
    assertEquals((await submit("engineer", M11, 60, { latitude: 200 })).status, 400);

    // S-3: a project without a manager
    const orphan = (await submit("otherEngineer", M31, 10)).body.data.id;
    assertEquals((await approve("engineer", orphan, 1)).status, 404);
    assertEquals((await approve("otherEngineer", orphan, 1)).status, 403);
    assertEquals((await approve("director", orphan, 1)).status, 200);

    // Two reviewers at the same moment: exactly one decision is recorded
    const race = (await submit("otherEngineer", M21, 20)).body.data.id;
    const both = await Promise.all([approve("otherManager", race, 1), call("director", "POST", `/api/milestones/updates/${race}/changes-requested`, { reason: "x" })]);
    assertEquals(both.map((r) => r.status).sort(), [200, 400]);
    await clearLimits();
  });

  await t.step("milestone status", async () => {
    const set = (as: Who, m: string, status: string) => call(as, "PUT", `/api/milestones/${m}/status`, { status });
    await sql`UPDATE milestones SET status = 'Pending' WHERE id = ${M12}`;
    assertEquals((await set("viewer", M12, "In Progress")).status, 403);
    assertEquals((await set("engineer", M12, "Completed")).status, 403, "engineers cannot skip approval");
    assertEquals((await set("engineer", M12, "In Progress")).status, 200, "engineers can start work");
    assertEquals((await set("engineer", M12, "Blocked")).status, 403);
    assertEquals((await set("manager", M12, "Completed")).status, 400, "not a valid move");
    assertEquals((await set("manager", M12, "Nonsense")).status, 400);
    const race = await Promise.all([set("manager", M12, "Blocked"), set("orgAdmin", M12, "Under Review")]);
    assert(race.filter((r) => r.status === 200).length === 1 && race.every((r) => [200, 400, 409].includes(r.status)), "one of two simultaneous changes wins");

    await sql`UPDATE milestones SET status = 'Pending' WHERE id = ${M12}`;
    await sql`INSERT INTO milestone_dependencies (organization_id, milestone_id, depends_on_milestone_id) VALUES (${DEMO}, ${M12}, ${M11})`;
    await sql`UPDATE organizations SET dependency_enforcement_mode = 'STRICT' WHERE id = ${DEMO}`;
    assertEquals((await set("engineer", M12, "In Progress")).status, 409);
    await sql`UPDATE organizations SET dependency_enforcement_mode = 'WARNING_ONLY' WHERE id = ${DEMO}`;
    const warned = await set("engineer", M12, "In Progress");
    assertEquals([warned.status, warned.body.warning.includes("M1")], [200, true]);
    await clearLimits();
  });

  await t.step("projects and teams", async () => {
    const project = { name: "New", address: "Pune", client: "C", type: "Residential", startDate: "2026-01-01", endDate: "2026-06-30" };
    const create = (extra: object) => call("orgAdmin", "POST", "/api/projects", { ...project, ...extra });
    const count = async () => (await sql`SELECT count(*)::int n FROM projects`)[0].n;
    const before = await count();
    for (const [why, bad] of Object.entries({
      "end before start": { endDate: "2025-01-01" }, "impossible date": { startDate: "2026-02-30" }, "no name": { name: " " }, "unknown type": { type: "Castle" },
      "person of another organization": { team: [{ userId: who.foreignAdmin, role: "manager" }] }, "deactivated person": { team: [{ userId: who.inactive, role: "manager" }] },
      "platform admin": { managerId: who.platform }, "same person twice": { team: [{ userId: who.manager, role: "manager" }, { userId: who.manager, role: "viewer" }] },
      "unknown role": { team: [{ userId: who.manager, role: "owner" }] }, "bad weight": { milestones: [{ name: "x", weight: 500 }] }, "unknown template": { templateId: NOWHERE },
    })) assertEquals((await create(bad)).status, 400, why);
    assertEquals(await count(), before, "refused requests leave nothing behind");

    // The current form's shape
    const made = await create({ managerId: who.manager, agentIds: [who.engineer, who.manager], milestones: [{ name: "A", weight: 60, dueDate: "2026-02-01" }, { name: "B", weight: 40 }], organization_id: OTHER });
    assertEquals([made.status, made.body.data.organization_id], [201, DEMO], "organization cannot be chosen by the caller");
    const N = made.body.data.id;
    const got = (await call("manager", "GET", `/api/projects/${N}`)).body.data;
    assertEquals([got.manager_id, got.agents.length, got.milestones.length], [who.manager, 1, 2]);

    const setTeam = (as: Who, team: unknown[]) => call(as, "PUT", `/api/projects/${N}/team`, { team });
    assertEquals((await setTeam("manager", [{ userId: who.foreignManager, role: "engineer" }])).status, 400);
    const changed = await setTeam("manager", [{ userId: who.manager, role: "manager" }, { userId: who.unassigned, role: "manager" }, { userId: who.viewer, role: "viewer" }]);
    assertEquals([changed.status, changed.body.data.length], [200, 3], changed.raw);
    assertEquals((await call("engineer", "GET", `/api/projects/${N}`)).status, 404, "removed people lose access at once");
    assertEquals((await call("unassigned", "PUT", `/api/projects/${N}`, { status: "Delayed" })).status, 200, "a second manager can manage");
    const [note] = await sql`SELECT count(*)::int n FROM notifications WHERE type = 'delay' AND reference_id = ${N} AND user_id = ${who.manager}`;
    assertEquals(note.n, 1);
    for (const extra of [{ percentDone: 100 }, { managerId: who.engineer }, { endDate: "2020-01-01" }]) assertEquals((await call("manager", "PUT", `/api/projects/${N}`, extra)).status, 400);

    assertEquals((await call("orgAdmin", "DELETE", `/api/projects/${P1}`)).status, 409, "known D-6 is explained, not a crash");
    assertEquals((await call("orgAdmin", "DELETE", `/api/projects/${N}`)).status, 200);
    assertEquals(await count(), before);

    // Deactivated people already on a team do not block editing it
    await sql`UPDATE profiles SET is_active = false WHERE id = ${who.engineer}`;
    const keep = [{ userId: who.manager, role: "manager" }, { userId: who.engineer, role: "engineer" }, { userId: who.viewer, role: "viewer" }];
    assertEquals((await call("manager", "PUT", `/api/projects/${P1}/team`, { team: keep })).status, 200);
    await sql`UPDATE profiles SET is_active = true WHERE id = ${who.engineer}`;
  });

  await t.step("organization users", async () => {
    const create = (b: object) => call("orgAdmin", "POST", "/api/users", { name: "Neha", email: "Neha@Test.com", password: "long-enough-1", orgRole: "director", ...b });
    for (const bad of [{ email: "nope" }, { password: "short" }, { orgRole: "platform_admin" }, { orgRole: undefined }, { name: "" }]) assertEquals((await create(bad)).status, 400, JSON.stringify(bad));
    const made = await create({ is_platform_admin: true, organization_id: OTHER });
    assertEquals([made.status, made.body.data.org_role, made.body.data.email], [201, "director", "neha@test.com"]);
    const N = made.body.data.id;
    const [row] = await sql`SELECT organization_id, is_platform_admin, role FROM profiles WHERE id = ${N}`;
    assertEquals([row.organization_id, row.is_platform_admin, row.role], [DEMO, false, "Agent"], "extra fields are ignored");
    assertEquals((await create({})).status, 409, "duplicate email");
    assertEquals((await call("orgAdmin", "PUT", `/api/users/${N}`, { orgRole: "member", isActive: false })).status, 200);
    assertEquals((await call("orgAdmin", "PUT", `/api/users/${who.orgAdmin}`, { orgRole: "member" })).status, 400, "cannot demote yourself");
    assertEquals((await call("orgAdmin", "PUT", `/api/users/${who.orgAdmin}`, { name: "Admin 2" })).status, 200);
    assertEquals((await call("orgAdmin", "PUT", `/api/users/${who.platform}`, { name: "x" })).status, 404, "platform admin is out of reach");
    assertEquals((await call("orgAdmin", "DELETE", `/api/users/${who.orgAdmin}`)).status, 400);
    assertEquals((await call("orgAdmin", "DELETE", `/api/users/${who.engineer}`)).status, 409, "has recorded work");
    assertEquals((await call("orgAdmin", "DELETE", `/api/users/${N}`)).status, 200);
    await clearLimits();
  });

  await t.step("platform: organizations", async () => {
    const list = (await call("platform", "GET", "/api/platform/organizations")).body.data;
    assertEquals(Object.keys(list[0]).sort(), ["created_at", "id", "name", "projects", "status", "users"], "counts only, no project data");
    const admin = { name: "Boss", email: "boss@new.test", password: "long-enough-1" };
    const made = await call("platform", "POST", "/api/platform/organizations", { name: "New Org", admin });
    assertEquals([made.status, made.body.data.admin.org_role], [201, "org_admin"]);
    assertEquals((await call("platform", "POST", "/api/platform/organizations", { name: "Dup", admin: admin })).status, 409);
    assertEquals((await sql`SELECT count(*)::int n FROM organizations WHERE name = 'Dup'`)[0].n, 0, "no organization without an administrator");
    assertEquals((await call("platform", "POST", `/api/platform/organizations/${DEMO}/admins`, { ...admin, email: "second@demo.test" })).status, 201);

    // Suspension locks the organization out immediately, and only that one
    assertEquals((await call("platform", "PUT", `/api/platform/organizations/${OTHER}`, { status: "suspended" })).status, 200);
    assertEquals((await call("foreignAdmin", "GET", "/api/projects")).status, 403);
    assertEquals((await call("manager", "GET", "/api/projects")).status, 200);
    await call("platform", "PUT", `/api/platform/organizations/${OTHER}`, { status: "active" });
    assertEquals((await call("foreignAdmin", "GET", "/api/projects")).status, 200);
  });

  await t.step("templates", async () => {
    const phases = [{ name: "A", weight: 100 }];
    const system = (await call("platform", "POST", "/api/templates", { name: "System", projectType: "Residential", phases })).body.data;
    const own = (await call("orgAdmin", "POST", "/api/templates", { name: "Own", projectType: "Residential", phases, organization_id: null })).body.data;
    assertEquals([system.organization_id, own.organization_id], [null, DEMO]);
    assertEquals((await call("orgAdmin", "POST", "/api/templates", { name: "Bad", projectType: "Residential", phases: [{ name: "A", weight: 90 }] })).status, 400);
    assertEquals((await call("orgAdmin", "PUT", `/api/templates/${system.id}`, { name: "x" })).status, 403);
    assertEquals((await call("platform", "PUT", `/api/templates/${own.id}`, { name: "x" })).status, 404, "platform admin cannot see an organization's templates");
    assert((await call("foreignAdmin", "GET", `/api/templates/${system.id}`)).status === 200);
    assertEquals((await call("orgAdmin", "DELETE", `/api/templates/${own.id}`)).status, 200);
  });

  await t.step("notifications are private", async () => {
    const mine = (await call("manager", "GET", "/api/notifications")).body;
    assert(mine.data.length > 0 && mine.data.every((n: { user_id: string }) => n.user_id === who.manager));
    await call("engineer", "PUT", `/api/notifications/${mine.data[0].id}/read`);
    assertEquals((await sql`SELECT is_read FROM notifications WHERE id = ${mine.data[0].id}`)[0].is_read, false, "cannot mark someone else's");
    assertEquals((await call("manager", "PUT", "/api/notifications/read-all")).status, 200);
    assertEquals((await call("manager", "GET", "/api/notifications")).body.unreadCount, 0);
  });

  await t.step("scheduled jobs need the secret (S-7)", async () => {
    const run = (job: string, secret?: string) => call(null, "POST", `/cron/${job}`, undefined, secret ? { "x-cron-secret": secret } : {});
    assertEquals((await run("retention-policies", "anything")).status, 401, "refused while no secret is configured");
    Deno.env.set("CRON_SECRET", "s3cret");
    assertEquals((await run("retention-policies")).status, 401);
    assertEquals((await run("retention-policies", "wrong")).status, 401);
    assertEquals((await call("orgAdmin", "POST", "/cron/retention-policies")).status, 401, "a signed-in user is not enough");
    assertEquals((await run("retention-policies", "s3cret")).status, 200);
    const snap = await run("generate-snapshots", "s3cret");
    assert(snap.status === 200 && snap.body.created > 0, snap.raw);
    assertEquals((await run("generate-snapshots", "s3cret")).body.created, 0, "once per day");
    await sql`UPDATE milestones SET due_date = current_date - 3 WHERE id = ${M12}`;
    assertEquals((await run("deadline-reminders", "s3cret")).body.sent, 2, "manager and engineer, not the viewer");
    assertEquals((await run("deadline-reminders", "s3cret")).body.sent, 0, "not repeated the same day");
  });

  await t.step("browser origins (S-8)", async () => {
    const allowed = async (origin: string) => (await call(null, "OPTIONS", "/api/projects", undefined, { Origin: origin, "Access-Control-Request-Method": "GET" })).headers.get("access-control-allow-origin") === origin;
    for (const o of ["https://construc-track-app.vercel.app", "https://construc-track-app-git-dev-papabravo87s-projects.vercel.app", "http://localhost:5173"]) assert(await allowed(o), o);
    const evil = ["https://evil.test", "https://construc-track-app.vercel.app.evil.test", "https://evil-papabravo87s-projects.vercel.app", "http://construc-track-app.vercel.app", "null"];
    for (const o of evil) assert(!await allowed(o), o);
    Deno.env.set("ALLOWED_ORIGINS", "https://real.test");
    assert(await allowed("https://real.test") && !await allowed("https://construc-track-app-git-dev-papabravo87s-projects.vercel.app"));
    Deno.env.delete("ALLOWED_ORIGINS");
  });

  await t.step("password reset (S-13)", async () => {
    const reset = (email: string, ip: string) => call(null, "POST", "/auth/reset-password", { email }, { "x-forwarded-for": ip });
    const [known, unknown] = [await reset("M1@test.com", "1.1.1.1"), await reset("nobody@test.com", "1.1.1.2")];
    assertEquals([known.status, known.raw], [unknown.status, unknown.raw], "same answer for any address");
    assertEquals(sentResets[0], { email: "m1@test.com", redirect: "https://app.test/update-password" });
    const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => reset(`x${i}@test.com`, "9.9.9.9")));
    assertEquals(burst.filter((r) => r.status === 200).length, 5, "exactly five, even in parallel (S-14)");
    assert(Number(burst.find((r) => r.status === 429)!.headers.get("retry-after")) > 0);
    assertEquals((await call(null, "GET", "/kv/anything")).status, 404, "S-9: no key-value endpoint");
  });

  await t.step("rate limit is audited", async () => {
    await clearLimits();
    const many = await Promise.all(Array.from({ length: 25 }, () => call("manager", "PUT", `/api/milestones/${M12}/status`, { status: "Archived" })));
    assertEquals(many.filter((r) => r.status === 429).length, 5);
    assert((await sql`SELECT count(*)::int n FROM security_audit_logs WHERE user_id = ${who.manager}`)[0].n > 0);
    await clearLimits();
  });

  await t.step("bad input never causes a server error or leaks details", async () => {
    for (const path of ["/api/projects/not-an-id", "/api/projects/1' OR '1'='1", `/api/milestones/${NOWHERE}`, `/api/projects/${NOWHERE}`]) assertEquals((await call("orgAdmin", "GET", encodeURI(path))).status, 404, path);
    const broken = await app.request("/server-v2/api/projects", { method: "POST", headers: { Authorization: `Bearer token-${who.orgAdmin}` }, body: "{not json" });
    assertEquals([broken.status, (await broken.json()).error], [400, "A JSON body is required"]);
    for (const b of [[], "text", 5, null]) assertEquals((await call("orgAdmin", "POST", "/api/projects", b)).status, 400);
    assertEquals((await call("orgAdmin", "GET", "/api/activity?limit=-5&offset=abc&entityType=project")).status, 200);
    assertEquals((await call("orgAdmin", "GET", "/api/activity?entityType=x")).status, 400);
    // A real internal failure
    await sql`ALTER TABLE notifications RENAME TO notifications_gone`;
    await sql`NOTIFY pgrst, 'reload schema'`;
    const failed = await call("manager", "GET", "/api/notifications");
    await sql`ALTER TABLE notifications_gone RENAME TO notifications`;
    assertEquals([failed.status, failed.body], [500, { error: "Something went wrong. Please try again." }]);
  });

  await sql.end();
  await gateway.shutdown();
});
