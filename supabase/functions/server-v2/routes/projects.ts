import { Hono } from "hono";
import { type AppEnv, type Capability, PROJECT_ROLES, type ProjectRole, requireOrg, requireProject, visibleProjects } from "../lib/access.ts";
import { db } from "../lib/db.ts";
import { logActivity, notify, projectMembers } from "../lib/events.ts";
import { ApiError, toError, unwrap } from "../lib/http.ts";
import { body, date, idParam, integer, list, objectList, oneOf, queryInt, text, uuid } from "../lib/input.ts";
import { MILESTONE, projectView, TEAM, UPDATE } from "../lib/views.ts";

const projects = new Hono<AppEnv>();
const TYPES = ["Residential", "Commercial"] as const;
const STATUSES = ["On Track", "Delayed", "Completed"] as const;
const ROLE_LABEL: Record<ProjectRole, string> = { manager: "project manager", engineer: "site engineer", viewer: "viewer" };
type Member = { userId: string; role: ProjectRole };

/** IDs of the projects on which the user holds a capability. */
async function projectsWith(c: Parameters<typeof requireOrg>[0], capability: Capability) {
  const { user, orgId } = requireOrg(c);
  const visible = await visibleProjects(user, orgId);
  return { user, orgId, ids: [...visible].filter(([, can]) => can.has(capability)).map(([id]) => id) };
}

// GET /projects — every project the user can open
projects.get("/", async (c) => {
  const { user, orgId } = requireOrg(c);
  const visible = await visibleProjects(user, orgId);
  if (!visible.size) return c.json({ data: [] });
  let query = db().from("projects").select(`*, ${TEAM}, milestones(${MILESTONE})`).eq("organization_id", orgId);
  // Someone who sees the whole organization needs no list of IDs in the request.
  if (!user.can.has("project.view.full")) query = query.in("id", [...visible.keys()]);
  const rows = unwrap(await query.order("created_at", { ascending: false })).filter((p) => visible.has(p.id));
  return c.json({ data: rows.map((p) => projectView(p, visible.get(p.id)!)) });
});

// GET /projects/manager/dashboard — projects the user reviews
projects.get("/manager/dashboard", async (c) => {
  const { orgId, ids } = await projectsWith(c, "update.review");
  if (!ids.length) return c.json({ data: { items: [], totalCount: 0 } });
  const rows = unwrap(await db().from("projects")
    .select("id, name, end_date, percent_done, milestones(due_date, status, is_archived, last_update, updates:milestone_updates(review_status))")
    .eq("organization_id", orgId).in("id", ids).neq("status", "Completed")
    .eq("milestones.updates.review_status", "pending"));
  const today = new Date().toISOString().slice(0, 10);
  const items = rows.map((p) => {
    const active = p.milestones.filter((m) => !m.is_archived);
    return {
      id: p.id, title: p.name, endDate: p.end_date, completionPercent: p.percent_done ?? 0,
      overdueMilestones: active.filter((m) => m.due_date && m.due_date < today && !["Completed", "Archived", "Cancelled"].includes(m.status)).length,
      pendingApprovals: active.filter((m) => m.updates.length).length,
      latestActivityAt: active.map((m) => m.last_update).filter(Boolean).sort().at(-1) ?? null,
    };
  }).sort((a, b) => (b.latestActivityAt ?? "").localeCompare(a.latestActivityAt ?? ""));
  return c.json({ data: { items: items.slice(0, queryInt(c, "limit", 50, 200)), totalCount: items.length } });
});

// GET /projects/review-queue — submissions waiting for this user's decision.
// Replaces the browser reading milestone_updates directly (S-5).
projects.get("/review-queue", async (c) => {
  const { user, ids } = await projectsWith(c, "update.review");
  if (!ids.length) return c.json({ data: [] });
  const rows = unwrap(await db().from("milestone_updates")
    .select("id, percent_done, note, photo_urls, created_at, agent_id, agent:profiles!milestone_updates_agent_id_fkey(name), milestone:milestones!inner(id, name, version_number, project_id, project:projects!inner(id, name))")
    .eq("review_status", "pending").in("milestone.project_id", ids).neq("agent_id", user.id)
    .order("created_at").limit(200));
  // deno-lint-ignore no-explicit-any
  return c.json({ data: rows.map((u: any) => ({
    updateId: u.id, milestoneId: u.milestone.id, milestoneName: u.milestone.name, versionNumber: u.milestone.version_number,
    projectId: u.milestone.project.id, projectName: u.milestone.project.name, agentName: u.agent?.name ?? null,
    percentDone: u.percent_done, note: u.note, photoUrls: u.photo_urls ?? [], submittedAt: u.created_at,
  })) });
});

// GET /projects/:id
projects.get("/:id", async (c) => {
  const id = idParam(c, "id");
  const { can } = await requireProject(c, id);
  const row = unwrap(await db().from("projects")
    .select(`*, ${TEAM}, milestones(${MILESTONE}, updates:milestone_updates(${UPDATE}))`).eq("id", id).single());
  return c.json({ data: projectView(row, can) });
});

// GET /projects/:id/activity — replaces the browser reading milestone_activity directly (L-8)
projects.get("/:id/activity", async (c) => {
  const id = idParam(c, "id");
  await requireProject(c, id, "project.view.full");
  const rows = unwrap(await db().from("milestone_activity")
    .select("id, milestone_id, user_id, activity_type, message, metadata, created_at")
    .eq("project_id", id).order("created_at", { ascending: false }).limit(queryInt(c, "limit", 100, 200)));
  return c.json({ data: rows });
});

// GET /projects/:id/assignable — people who can be put on the team
projects.get("/:id/assignable", async (c) => {
  const { orgId } = await requireProject(c, idParam(c, "id"), "project.team.manage");
  return c.json({ data: unwrap(await db().from("profiles").select("id, name, org_role")
    .eq("organization_id", orgId).eq("is_active", true).order("name")) });
});

function parseTeam(b: Record<string, unknown>): Member[] {
  const members = objectList(b, "team", 200).map((m) => ({ userId: uuid(m, "userId"), role: oneOf(m, "role", PROJECT_ROLES) }));
  if (new Set(members.map((m) => m.userId)).size !== members.length) throw new ApiError(400, "Each person can hold only one role on a project");
  return members;
}

async function assertInOrganization(orgId: string, userIds: string[]) {
  if (!userIds.length) return;
  const found = unwrap(await db().from("profiles").select("id").eq("organization_id", orgId).eq("is_active", true).in("id", userIds));
  if (found.length !== new Set(userIds).size) throw new ApiError(400, "Some people are not active members of your organization");
}

const notifyAssigned = (orgId: string, project: { id: string; name: string }, members: Member[]) =>
  Promise.all(PROJECT_ROLES.map((role) => notify({
    orgId, userIds: members.filter((m) => m.role === role).map((m) => m.userId), type: "assignment", referenceId: project.id,
    title: "New Project Assignment", body: `You have been assigned to "${project.name}" as ${ROLE_LABEL[role]}`,
  })));

// POST /projects
projects.post("/", async (c) => {
  const { user, orgId } = requireOrg(c, "project.create");
  const b = await body(c);
  const project = {
    organization_id: orgId, created_by: user.id, status: "On Track", percent_done: 0,
    name: text(b, "name"), address: text(b, "address", 500), client: text(b, "client"), type: oneOf(b, "type", TYPES),
    start_date: date(b, "startDate"), end_date: date(b, "endDate"), template_id: b.templateId ? uuid(b, "templateId") : null,
  };
  if (project.end_date < project.start_date) throw new ApiError(400, "The end date is before the start date");

  // The current form sends one manager and a list of agents; the new one sends team.
  if (!b.team) {
    const agents = list(b, "agentIds", 200).filter((id) => id !== b.managerId);
    b.team = [...(b.managerId ? [{ userId: b.managerId, role: "manager" }] : []), ...agents.map((userId) => ({ userId, role: "engineer" }))];
  }
  const team = parseTeam(b);
  const milestones = objectList(b, "milestones", 100).map((m, sort_order) => ({
    organization_id: orgId, name: text(m, "name"), weight: integer(m, "weight", 0, 100),
    due_date: m.dueDate ? date(m, "dueDate") : null, sort_order, percent_done: 0,
  }));
  await assertInOrganization(orgId, team.map((m) => m.userId));
  if (project.template_id) {
    const template = unwrap(await db().from("templates").select("organization_id").eq("id", project.template_id).maybeSingle());
    if (!template || (template.organization_id && template.organization_id !== orgId)) throw new ApiError(400, "Unknown template");
  }

  const created = unwrap(await db().from("projects").insert(project).select().single());
  try {
    if (team.length) {
      unwrap(await db().from("project_assignments").insert(team.map((m) => ({
        organization_id: orgId, project_id: created.id, user_id: m.userId, role: m.role, assigned_by: user.id,
      }))).select("id"));
    }
    if (milestones.length) unwrap(await db().from("milestones").insert(milestones.map((m) => ({ ...m, project_id: created.id }))).select("id"));
  } catch (e) {
    await db().from("projects").delete().eq("id", created.id); // never leave half a project
    throw e;
  }
  await notifyAssigned(orgId, created, team);
  await logActivity({ orgId, userId: user.id, action: "created", entity: "project", entityId: created.id, details: { name: created.name } });
  return c.json({ data: created }, 201);
});

// PUT /projects/:id — details only. Progress comes from approvals; people from /team.
projects.put("/:id", async (c) => {
  const id = idParam(c, "id");
  const { user, orgId } = await requireProject(c, id, "project.edit");
  const b = await body(c);
  for (const key of ["managerId", "agentIds"]) if (key in b) throw new ApiError(400, "Use PUT /projects/:id/team to change people");
  if ("percentDone" in b) throw new ApiError(400, "Project progress is calculated from approved updates");

  const changes: Record<string, unknown> = {};
  if ("name" in b) changes.name = text(b, "name");
  if ("address" in b) changes.address = text(b, "address", 500);
  if ("client" in b) changes.client = text(b, "client");
  if ("type" in b) changes.type = oneOf(b, "type", TYPES);
  if ("status" in b) changes.status = oneOf(b, "status", STATUSES);
  if ("startDate" in b) changes.start_date = date(b, "startDate");
  if ("endDate" in b) changes.end_date = date(b, "endDate");
  if (!Object.keys(changes).length) throw new ApiError(400, "Nothing to change");

  const before = unwrap(await db().from("projects").select("status, start_date, end_date").eq("id", id).single());
  const { start_date, end_date } = { ...before, ...changes };
  if (end_date < start_date) throw new ApiError(400, "The end date is before the start date");

  const project = unwrap(await db().from("projects")
    .update({ ...changes, updated_at: new Date().toISOString() }).eq("id", id).select().single());

  if (project.status === "Delayed" && before.status !== "Delayed") {
    const admins = unwrap(await db().from("profiles").select("id").eq("organization_id", orgId).eq("org_role", "org_admin").eq("is_active", true));
    await notify({
      orgId, userIds: [...await projectMembers(id, ["manager"]), ...admins.map((a) => a.id)], type: "delay", referenceId: id,
      title: "Project Delayed", body: `Project "${project.name}" has been marked as Delayed`,
    });
  }
  await logActivity({ orgId, userId: user.id, action: "updated", entity: "project", entityId: id, details: changes });
  return c.json({ data: project });
});

// PUT /projects/:id/team — replaces the team with the given list
projects.put("/:id/team", async (c) => {
  const id = idParam(c, "id");
  const { user, orgId } = await requireProject(c, id, "project.team.manage");
  const b = await body(c);
  if (!Array.isArray(b.team)) throw new ApiError(400, "team is required");
  const wanted = parseTeam(b);

  const current = unwrap(await db().from("project_assignments").select("user_id, role").eq("project_id", id));
  const roleNow = new Map(current.map((m) => [m.user_id, m.role]));
  const changed = wanted.filter((m) => roleNow.get(m.userId) !== m.role);
  const removed = current.filter((m) => !wanted.some((w) => w.userId === m.user_id)).map((m) => m.user_id);
  // Only people being added or changed must be active; someone deactivated may stay listed.
  await assertInOrganization(orgId, changed.map((m) => m.userId));

  if (changed.length) {
    unwrap(await db().from("project_assignments").upsert(changed.map((m) => ({
      organization_id: orgId, project_id: id, user_id: m.userId, role: m.role, assigned_by: user.id,
    })), { onConflict: "project_id,user_id" }).select("id"));
  }
  if (removed.length) {
    const { error } = await db().from("project_assignments").delete().eq("project_id", id).in("user_id", removed);
    if (error) throw toError(error);
  }
  const project = unwrap(await db().from("projects").select(`id, name, ${TEAM}`).eq("id", id).single());
  await notifyAssigned(orgId, project, changed);
  if (changed.length || removed.length) {
    await logActivity({ orgId, userId: user.id, action: "team_changed", entity: "project", entityId: id, details: { changed, removed } });
  }
  return c.json({ data: (projectView({ ...project, milestones: [] }, new Set(["project.view.full"])) as { team: unknown }).team });
});

// DELETE /projects/:id
projects.delete("/:id", async (c) => {
  const id = idParam(c, "id");
  const { user, orgId } = await requireProject(c, id, "project.delete");
  const { data, error } = await db().from("projects").delete().eq("id", id).select("name");
  if (error?.message.includes("Audit logs are immutable")) { // D-6, Wave 4
    throw new ApiError(409, "This project has recorded activity, so it cannot be deleted. Mark it as Completed instead.");
  }
  if (error) throw toError(error);
  await logActivity({ orgId, userId: user.id, action: "deleted", entity: "project", entityId: id, details: { name: data?.[0]?.name } });
  return c.json({ success: true });
});

export default projects;
