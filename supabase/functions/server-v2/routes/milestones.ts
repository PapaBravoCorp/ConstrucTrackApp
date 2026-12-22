import { Hono } from "hono";
import { type AppEnv, requireMilestone, requireProject } from "../lib/access.ts";
import { supabaseUrl } from "../lib/config.ts";
import { db } from "../lib/db.ts";
import { notify, projectMembers } from "../lib/events.ts";
import { ApiError, forbidden, notFound, toError, unwrap } from "../lib/http.ts";
import { body, idParam, integer, list, oneOf, optionalNumber, optionalText, text } from "../lib/input.ts";
import { clientIp, rateLimit } from "../lib/rateLimit.ts";
import { MILESTONE, teamMilestone, UPDATE, viewerMilestone } from "../lib/views.ts";
import { isValidTransition, type MilestoneStatus } from "../lib/workflowTransitions.ts";

const milestones = new Hono<AppEnv>();
const STATUSES: MilestoneStatus[] = ["Pending", "In Progress", "Under Review", "Completed", "Reopened", "Rejected", "Blocked", "Cancelled", "Archived"];
const CATEGORIES = ["work_incomplete", "incorrect_photo", "quantity_mismatch", "safety_concern", "clarification_needed", "scope_deviation"] as const;

// GET /milestones/:projectId
milestones.get("/:projectId", async (c) => {
  const projectId = idParam(c, "projectId");
  const { full } = await requireProject(c, projectId);
  const rows = unwrap(await db().from("milestones").select(`${MILESTONE}, updates:milestone_updates(${UPDATE})`)
    .eq("project_id", projectId).order("sort_order"));
  return c.json({ data: full ? rows.map(teamMilestone) : rows.filter((m) => !m.is_archived).map(viewerMilestone) });
});

const limit = (c: Parameters<typeof requireProject>[0], kind: "uploads" | "transitions") => {
  const { id } = c.get("user");
  return rateLimit(kind, id, { userId: id, path: c.req.path, ip: clientIp((n) => c.req.header(n)) });
};

// POST /milestones/:milestoneId/update — submit progress
milestones.post("/:milestoneId/update", async (c) => {
  const { user, orgId, milestone } = await requireMilestone(c, idParam(c, "milestoneId"), "update.submit");
  await limit(c, "uploads");
  const b = await body(c);
  // Only photos uploaded to this milestone's own folder
  const folder = `${supabaseUrl()}/storage/v1/object/public/site-photos/${orgId}/${milestone.project_id}/${milestone.id}/`;
  const photos = list(b, "photoUrls", 10);
  if (!photos.every((u) => typeof u === "string" && u.startsWith(folder) && !u.includes(".."))) throw new ApiError(400, "photoUrls contains an unknown photo");

  // Permission is checked again, and the managers notified, inside the function.
  const id = unwrap(await db().rpc("submit_milestone_update_v2", {
    p_milestone_id: milestone.id, p_actor_id: user.id,
    p_percent_done: integer(b, "percentDone", 0, 100), p_note: optionalText(b, "note"), p_photo_urls: photos,
    p_latitude: optionalNumber(b, "latitude", -90, 90), p_longitude: optionalNumber(b, "longitude", -180, 180),
  }));
  return c.json({ data: { id, review_status: "pending" } }, 201);
});

// POST /milestones/updates/:updateId/<decision>
const DECISIONS = {
  "approve": "approved", "reject": "rejected", "changes-requested": "changes_requested", "rework-required": "rework_required",
} as const;

milestones.post("/updates/:updateId/:action{approve|reject|changes-requested|rework-required}", async (c) => {
  const updateId = idParam(c, "updateId");
  const decision = DECISIONS[c.req.param("action") as keyof typeof DECISIONS];
  const update = unwrap(await db().from("milestone_updates").select("milestone_id").eq("id", updateId).maybeSingle());
  if (!update) throw notFound("Update");
  const { user } = await requireMilestone(c, update.milestone_id, "update.review")
    .catch((e) => { throw e instanceof ApiError && e.status === 404 ? notFound("Update") : e; });
  await limit(c, "transitions");

  const b = await body(c);
  const notes = decision === "approved" ? optionalText(b, "approvalNotes")
    : decision === "rejected" ? optionalText(b, "rejectionReason")
    : text(b, "reason", 2000);
  const { error } = await db().rpc("review_milestone_update_v2", {
    p_update_id: updateId, p_reviewer_id: user.id, p_decision: decision, p_notes: notes,
    p_category: b.category ? oneOf(b, "category", CATEGORIES) : null,
    p_expected_version: decision === "approved" ? integer(b, "expectedVersion", 0, 1_000_000) : null,
  });
  if (error) throw toError(error);
  return c.json({ data: { success: true } });
});

/** Names of milestones that must be completed first. */
async function unmetDependencies(milestoneId: string): Promise<string[]> {
  const rows = unwrap(await db().from("milestone_dependencies")
    .select("required:milestones!milestone_dependencies_depends_on_milestone_id_fkey(name, status)").eq("milestone_id", milestoneId));
  // deno-lint-ignore no-explicit-any
  return rows.map((r: any) => r.required).filter((m) => m && m.status !== "Completed").map((m) => m.name);
}

const ACTIVITY: Partial<Record<MilestoneStatus, string>> = {
  Completed: "APPROVED", Rejected: "REJECTED", Reopened: "REOPENED", Archived: "MILESTONE_ARCHIVED",
};

// PUT /milestones/:milestoneId/status
milestones.put("/:milestoneId/status", async (c) => {
  const { user, orgId, milestone, can } = await requireMilestone(c, idParam(c, "milestoneId"));
  const next = oneOf(await body(c), "status", STATUSES);
  const now = (milestone.status ?? "Pending") as MilestoneStatus;
  // Project editors may make any valid move. People who submit updates may only start work.
  const startsWork = now === "Pending" && next === "In Progress";
  if (!can.has("project.edit") && !(startsWork && can.has("update.submit"))) throw forbidden();
  await limit(c, "transitions");
  if (!isValidTransition(now, next)) throw new ApiError(400, `A milestone cannot go from ${now} to ${next}`);
  if (now === next) return c.json({ data: { id: milestone.id, status: now } });

  const record = (activity_type: string, message: string) => db().from("milestone_activity").insert({
    organization_id: orgId, project_id: milestone.project_id, milestone_id: milestone.id, user_id: user.id,
    activity_type, message, metadata: { from: now, to: next },
  });

  let warning: string | undefined;
  if (next === "In Progress") {
    const unmet = await unmetDependencies(milestone.id);
    const { mode } = unwrap(await db().from("organizations").select("mode:dependency_enforcement_mode").eq("id", orgId).single());
    if (unmet.length && mode !== "DISABLED") {
      warning = `These milestones should be completed first: ${unmet.join(", ")}`;
      await record("DEPENDENCY_VIOLATED", warning);
      await notify({ orgId, userIds: await projectMembers(milestone.project_id, ["manager"]), type: "system", referenceId: milestone.project_id, title: "Dependency Violation", body: `${milestone.name}: ${warning}` });
      if (mode === "STRICT") throw new ApiError(409, warning);
    }
  }

  // Only succeeds if nobody changed the status in the meantime.
  const updated = unwrap(await db().from("milestones").update({ status: next, updated_at: new Date().toISOString() })
    .eq("id", milestone.id).eq("status", now).select(MILESTONE));
  if (!updated.length) throw new ApiError(409, "This milestone was changed by someone else. Refresh and try again.");
  const { error } = await record(ACTIVITY[next] ?? "STATUS_CHANGE", `${user.name} changed the status from ${now} to ${next}`);
  if (error) console.error(JSON.stringify({ event: "activity_failed", message: error.message }));
  return c.json({ data: updated[0], warning });
});

export default milestones;
