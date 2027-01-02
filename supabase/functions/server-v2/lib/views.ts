/**
 * What a project looks like to each kind of user.
 * teamView: managers, engineers, directors, org admins.
 * viewerView (R-5): approved progress only. Built by listing what is
 * included, so a new database column stays hidden until it is added here.
 */
import type { Capability } from "./access.ts";
import { computeScheduleStatus } from "./scheduleStatus.ts";
import type { MilestoneStatus } from "./workflowTransitions.ts";

// deno-lint-ignore no-explicit-any
type Row = any;

export const TEAM = "team:project_assignments(role, assigned_at, user:profiles!project_assignments_user_org_fkey(id, name, email, is_active))";
export const MILESTONE = "id, project_id, name, weight, percent_done, sort_order, status, start_date, due_date, last_update, thumbnail_url, version_number, is_archived, created_at";
export const UPDATE = "id, milestone_id, agent_id, percent_done, note, photo_urls, latitude, longitude, created_at, review_status, submitted_for_review_at, reviewed_at, approval_notes, rejection_reason, rejection_category, agent:profiles!milestone_updates_agent_id_fkey(id, name)";

const byTime = (a: Row, b: Row) => Date.parse(a.created_at) - Date.parse(b.created_at);
const byOrder = (a: Row, b: Row) => a.sort_order - b.sort_order;
const team = (p: Row) => (p.team ?? []).toSorted((a: Row, b: Row) => Date.parse(a.assigned_at) - Date.parse(b.assigned_at));

export function teamMilestone(m: Row) {
  return {
    ...m,
    schedule_status: computeScheduleStatus((m.status ?? "Pending") as MilestoneStatus, m.due_date ?? null),
    ...(m.updates && { updates: m.updates.toSorted(byTime) }),
  };
}

export function teamView(p: Row, can: Set<Capability>) {
  const members = team(p);
  const manager = members.find((t: Row) => t.role === "manager")?.user ?? null;
  return {
    ...p,
    team: members.map((t: Row) => ({ user_id: t.user.id, role: t.role, name: t.user.name, email: t.user.email, is_active: t.user.is_active })),
    // Shapes the current screens already read
    manager_id: manager?.id ?? null,
    manager,
    agents: members.filter((t: Row) => t.role === "engineer").map((t: Row) => ({ agent_id: t.user.id, profile: t.user })),
    milestones: (p.milestones ?? []).map(teamMilestone).sort(byOrder),
    capabilities: [...can].sort(),
  };
}

/**
 * Statuses a viewer sees under another name. Reviews and rejections are
 * internal. Stopped work is not hidden: it shows as On Hold, without a reason.
 */
const VIEWER_STATUS: Record<string, string> = {
  "Under Review": "In Progress", "Rejected": "In Progress", "Reopened": "In Progress", "Blocked": "On Hold",
};

export function viewerMilestone(m: Row) {
  const approved = (m.updates ?? []).filter((u: Row) => u.review_status === "approved").sort(byTime);
  return {
    id: m.id, project_id: m.project_id, name: m.name, weight: m.weight, percent_done: m.percent_done,
    sort_order: m.sort_order, status: VIEWER_STATUS[m.status] ?? m.status, start_date: m.start_date, due_date: m.due_date, created_at: m.created_at,
    schedule_status: computeScheduleStatus((m.status ?? "Pending") as MilestoneStatus, m.due_date ?? null),
    // The stored values change on submission, before approval, so derive them.
    last_update: approved.at(-1)?.reviewed_at ?? approved.at(-1)?.created_at ?? null,
    thumbnail_url: approved.findLast((u: Row) => u.photo_urls?.length)?.photo_urls[0] ?? null,
    updates: approved.map((u: Row) => ({
      id: u.id, milestone_id: u.milestone_id, percent_done: u.percent_done, photo_urls: u.photo_urls ?? [],
      created_at: u.created_at, review_status: "approved",
    })),
  };
}

export function viewerView(p: Row, can: Set<Capability>) {
  const manager = team(p).find((t: Row) => t.role === "manager")?.user;
  return {
    id: p.id, organization_id: p.organization_id, name: p.name, address: p.address, type: p.type, client: p.client,
    status: p.status, percent_done: p.percent_done, start_date: p.start_date, end_date: p.end_date, created_at: p.created_at,
    manager: manager ? { id: manager.id, name: manager.name } : null,
    team: [], agents: [],
    milestones: (p.milestones ?? []).filter((m: Row) => !m.is_archived).map(viewerMilestone).sort(byOrder),
    capabilities: [...can].sort(),
  };
}

export const projectView = (p: Row, can: Set<Capability>) =>
  can.has("project.view.full") ? teamView(p, can) : viewerView(p, can);
