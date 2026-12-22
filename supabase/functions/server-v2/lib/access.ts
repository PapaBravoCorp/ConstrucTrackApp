/**
 * The only place that decides who may do what.
 *
 * Permissions live in the database table role_capabilities and are resolved
 * by org_capabilities() and project_capabilities(). Routes ask for a
 * capability, never for a role.
 */
import type { Context, MiddlewareHandler } from "hono";
import { db } from "./db.ts";
import { ApiError, forbidden, notFound, unwrap } from "./http.ts";

export type Capability =
  | "platform.orgs.manage" | "platform.templates.manage" | "platform.stats.view"
  | "org.users.manage" | "org.templates.manage" | "org.activity.view"
  | "project.create" | "project.delete" | "project.edit" | "project.team.manage"
  | "project.view.full" | "project.view.filtered"
  | "update.submit" | "update.review";

export const ORG_ROLES = ["org_admin", "director", "member"] as const;
export const PROJECT_ROLES = ["manager", "engineer", "viewer"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export interface CurrentUser {
  id: string;
  name: string;
  email: string | null;
  isPlatformAdmin: boolean;
  /** null only for the platform admin */
  organization: { id: string; name: string } | null;
  orgRole: OrgRole | null;
  can: Set<Capability>;
}
export type AppEnv = { Variables: { user: CurrentUser } };
type Ctx = Context<AppEnv>;

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!token) throw new ApiError(401, "Please sign in");

  const { data: { user: account } } = await db().auth.getUser(token);
  if (!account) throw new ApiError(401, "Your session has expired. Please sign in again.");

  const profile = unwrap(await db().from("profiles")
    .select("id, name, email, is_active, is_platform_admin, org_role, organization:organizations!profiles_organization_id_fkey(id, name, status)")
    .eq("id", account.id).maybeSingle());
  if (!profile) throw new ApiError(403, "Your account is not set up yet. Contact your administrator.");
  if (!profile.is_active) throw new ApiError(403, "Your account is deactivated. Contact your administrator.");

  const org = profile.organization as unknown as { id: string; name: string; status: string } | null;
  if (!profile.is_platform_admin) {
    if (!org) throw new ApiError(403, "Your account is not part of an organization yet. Contact your administrator.");
    if (org.status !== "active") throw new ApiError(403, "Your organization's access is suspended.");
  }

  const capabilities = unwrap(await db().rpc("org_capabilities", { p_user_id: profile.id })) as Capability[];
  c.set("user", {
    id: profile.id,
    name: profile.name,
    email: profile.email,
    isPlatformAdmin: profile.is_platform_admin,
    organization: org && { id: org.id, name: org.name },
    orgRole: profile.org_role,
    can: new Set(capabilities),
  });
  await next();
};

/** For organization-wide actions. Returns the user with a guaranteed organization. */
export function requireOrg(c: Ctx, capability?: Capability) {
  const user = c.get("user");
  if (!user.organization) throw forbidden();
  if (capability && !user.can.has(capability)) throw forbidden();
  return { user, orgId: user.organization.id };
}

export function requirePlatform(c: Ctx, capability: Capability): CurrentUser {
  const user = c.get("user");
  if (!user.isPlatformAdmin || !user.can.has(capability)) throw forbidden();
  return user;
}

/**
 * For anything about one project. A project the user cannot see is reported
 * as "not found", so IDs cannot be probed; a visible project with a missing
 * permission is "forbidden".
 */
export async function requireProject(c: Ctx, projectId: string, capability?: Capability) {
  const { user, orgId } = requireOrg(c);
  const can = new Set(unwrap(
    await db().rpc("project_capabilities", { p_user_id: user.id, p_project_id: projectId }),
  ) as Capability[]);
  const full = can.has("project.view.full");
  if (!full && !can.has("project.view.filtered")) throw notFound("Project");
  if (capability && !can.has(capability)) throw forbidden();
  return { user, orgId, can, full };
}

/** Same check, starting from a milestone or an update. */
export async function requireMilestone(c: Ctx, milestoneId: string, capability?: Capability) {
  const milestone = unwrap(await db().from("milestones")
    .select("id, name, status, project_id, organization_id").eq("id", milestoneId).maybeSingle());
  if (!milestone) throw notFound("Milestone");
  const access = await requireProject(c, milestone.project_id, capability)
    .catch((e) => { throw e instanceof ApiError && e.status === 404 ? notFound("Milestone") : e; });
  return { ...access, milestone };
}

/**
 * Every project the user can open, with their capabilities on it.
 * Mirrors project_capabilities() for lists, from the same table.
 */
export async function visibleProjects(user: CurrentUser, orgId: string): Promise<Map<string, Set<Capability>>> {
  const [assignments, rules, projects] = await Promise.all([
    db().from("project_assignments").select("project_id, role").eq("user_id", user.id).eq("organization_id", orgId),
    db().from("role_capabilities").select("role, capability").eq("scope", "project"),
    user.can.has("project.view.full")
      ? db().from("projects").select("id").eq("organization_id", orgId)
      : Promise.resolve({ data: [] as { id: string }[], error: null }),
  ]);
  const byRole = Map.groupBy(unwrap(rules) as { role: string; capability: Capability }[], (r) => r.role);
  const result = new Map<string, Set<Capability>>(unwrap(projects).map((p) => [p.id, new Set(user.can)]));
  for (const a of unwrap(assignments)) {
    const own = byRole.get(a.role)?.map((r) => r.capability) ?? [];
    result.set(a.project_id, new Set([...user.can, ...own]));
  }
  return result;
}
