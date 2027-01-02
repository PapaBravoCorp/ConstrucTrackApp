import { db } from "./db.ts";

type LogEntry = { orgId: string | null; userId: string; action: string; entity: "project" | "milestone" | "user" | "template" | "organization"; entityId: string; details?: unknown };

/** Organization audit log. A failure is recorded but never undoes the action it describes. */
export async function logActivity(e: LogEntry) {
  const { error } = await db().from("activity_log").insert({
    organization_id: e.orgId, user_id: e.userId, action: e.action,
    entity_type: e.entity, entity_id: e.entityId, details: e.details ?? null,
  });
  if (error) console.error(JSON.stringify({ event: "activity_log_failed", action: e.action, entity: e.entity, message: error.message }));
}

type Notice = { orgId: string; userIds: Iterable<string>; title: string; body: string; type: string; referenceId: string };

export async function notify(n: Notice) {
  const rows = [...new Set(n.userIds)].map((user_id) => ({
    user_id, organization_id: n.orgId, title: n.title, body: n.body, type: n.type, reference_id: n.referenceId,
  }));
  if (!rows.length) return;
  const { error } = await db().from("notifications").insert(rows);
  if (error) console.error(JSON.stringify({ event: "notify_failed", type: n.type, message: error.message }));
}

/** Active people holding one of the roles on a project. */
export async function projectMembers(projectId: string, roles: string[]): Promise<string[]> {
  const { data } = await db().from("project_assignments")
    .select("user_id, user:profiles!project_assignments_user_org_fkey!inner(is_active)")
    .eq("project_id", projectId).in("role", roles).eq("user.is_active", true);
  return (data ?? []).map((r) => r.user_id);
}
