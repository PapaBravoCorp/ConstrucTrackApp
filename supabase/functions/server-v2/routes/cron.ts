import { type Context, Hono, type Next } from "hono";
import { cronSecret } from "../lib/config.ts";
import { db } from "../lib/db.ts";
import { ApiError, toError, unwrap } from "../lib/http.ts";
import { computeHealthScore } from "../lib/healthScore.ts";

const cron = new Hono();
const DAY = 86_400_000;
const FINISHED = ["Completed", "Archived", "Cancelled"];

const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

// S-7: callable only with the x-cron-secret header. Without a configured
// CRON_SECRET every call is refused.
cron.use("*", async (c: Context, next: Next) => {
  const secret = cronSecret();
  const given = c.req.header("x-cron-secret") ?? "";
  if (!secret) throw new ApiError(401, "Unauthorized");
  const [a, b] = await Promise.all([digest(secret), digest(given)]); // equal lengths, compared in constant time
  if (a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) !== 0) throw new ApiError(401, "Unauthorized");
  await next();
});

// POST /cron/generate-snapshots — one row per active project per day
cron.post("/generate-snapshots", async (c) => {
  const today = new Date().toISOString().slice(0, 10);
  const projects = unwrap(await db().from("projects")
    .select("id, organization_id, milestones(status, percent_done, due_date, weight, is_archived, last_update)").neq("status", "Completed"));
  const done = new Set(unwrap(await db().from("project_progress_snapshots").select("project_id").eq("snapshot_date", today)).map((s) => s.project_id));

  const rows = projects.filter((p) => !done.has(p.id)).flatMap((p) => {
    const ms = p.milestones.filter((m) => !m.is_archived && m.status !== "Cancelled");
    if (!ms.length) return [];
    const weight = ms.reduce((s, m) => s + m.weight, 0);
    const percent = (value: (m: typeof ms[number]) => number) => weight ? ms.reduce((s, m) => s + m.weight * value(m), 0) / weight : 0;
    const open = ms.filter((m) => !FINISHED.includes(m.status));
    const delayed = open.filter((m) => m.due_date && m.due_date < today).length;
    const blocked = ms.filter((m) => m.status === "Blocked").length;
    const { score, tier } = computeHealthScore({
      delayedMilestonesCount: delayed, criticalBlockersCount: blocked,
      staleMilestoneCount: open.filter((m) => m.last_update && Date.now() - Date.parse(m.last_update) > 5 * DAY).length,
      overdueReviewSlaCount: 0, unresolvedRejectedCount: 0,
    });
    return [{
      organization_id: p.organization_id, project_id: p.id, snapshot_date: today,
      operational_progress_percent: percent((m) => m.percent_done ?? 0),
      approved_progress_percent: percent((m) => m.status === "Completed" ? 100 : 0),
      health_score: score, health_tier: tier, delayed_milestone_count: delayed,
      completed_milestone_count: ms.filter((m) => m.status === "Completed").length, active_blockers_count: blocked,
    }];
  });
  if (rows.length) {
    const { error } = await db().from("project_progress_snapshots").insert(rows);
    if (error) throw toError(error);
  }
  return c.json({ success: true, created: rows.length });
});

// POST /cron/deadline-reminders — milestones overdue or due within 48 hours.
// A person gets the same reminder at most once in 24 hours.
cron.post("/deadline-reminders", async (c) => {
  const today = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
  const due = unwrap(await db().from("milestones")
    .select("name, due_date, organization_id, project:projects!inner(id, name, status, organization:organizations!inner(status), team:project_assignments(user_id, role, user:profiles!project_assignments_user_org_fkey(is_active)))")
    .not("status", "in", `(${FINISHED.map((s) => `"${s}"`).join(",")})`).eq("is_archived", false)
    .lte("due_date", until).neq("project.status", "Completed").eq("project.organization.status", "active"));
  const recent = unwrap(await db().from("notifications").select("user_id, reference_id, body").eq("type", "delay")
    .gte("created_at", new Date(Date.now() - DAY).toISOString()));
  const sent = new Set(recent.map((n) => `${n.user_id}|${n.reference_id}|${n.body}`));

  // deno-lint-ignore no-explicit-any
  const rows = due.flatMap((m: any) => m.project.team
    .filter((t: { role: string; user: { is_active: boolean } }) => t.role !== "viewer" && t.user.is_active)
    .map((t: { user_id: string }) => ({
      user_id: t.user_id, organization_id: m.organization_id, type: "delay", reference_id: m.project.id,
      title: m.due_date < today ? `"${m.name}" is overdue` : `"${m.name}" is due soon`,
      body: `"${m.name}" on "${m.project.name}" ${m.due_date < today ? "was" : "is"} due ${m.due_date}. Please update its progress.`,
    }))).filter((n) => !sent.has(`${n.user_id}|${n.reference_id}|${n.body}`));
  if (rows.length) {
    const { error } = await db().from("notifications").insert(rows);
    if (error) throw toError(error);
  }
  return c.json({ success: true, sent: rows.length });
});

// POST /cron/retention-policies
cron.post("/retention-policies", async (c) => {
  const before = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const [letters, logs, limits] = await Promise.all([
    db().from("notifications").delete({ count: "exact" }).eq("delivery_status", "dead_letter").lt("created_at", before(90)),
    db().from("security_audit_logs").delete({ count: "exact" }).lt("created_at", before(30)),
    db().from("rate_limits").delete({ count: "exact" }).lt("expires_at", new Date().toISOString()),
  ]);
  for (const { error } of [letters, logs, limits]) if (error) throw toError(error);
  return c.json({ success: true, deletedDeadLetters: letters.count, deletedLogs: logs.count, deletedRateLimits: limits.count });
});

export default cron;
