import { Hono } from "hono";
import { type AppEnv, ORG_ROLES, requireOrg } from "../lib/access.ts";
import { createOrgUser, USER_FIELDS } from "../lib/accounts.ts";
import { db } from "../lib/db.ts";
import { logActivity } from "../lib/events.ts";
import { ApiError, notFound, unwrap } from "../lib/http.ts";
import { body, email, idParam, oneOf, password, text } from "../lib/input.ts";
import { rateLimit } from "../lib/rateLimit.ts";

// People of the caller's own organization. Everyone else is "not found".
const users = new Hono<AppEnv>();

users.get("/", async (c) => {
  const { orgId } = requireOrg(c, "org.users.manage");
  return c.json({ data: unwrap(await db().from("profiles").select(`${USER_FIELDS}, assignments:project_assignments!project_assignments_user_org_fkey(project_id, role)`)
    .eq("organization_id", orgId).order("created_at", { ascending: false })) });
});

users.post("/", async (c) => {
  const { user, orgId } = requireOrg(c, "org.users.manage");
  const b = await body(c);
  const input = { orgId, name: text(b, "name"), email: email(b), password: password(b), orgRole: oneOf(b, "orgRole", ORG_ROLES) };
  await rateLimit("user-create", user.id, { userId: user.id, path: c.req.path });
  const created = await createOrgUser(input);
  await logActivity({ orgId, userId: user.id, action: "created", entity: "user", entityId: created.id, details: { name: input.name, email: input.email, org_role: input.orgRole } });
  return c.json({ data: created }, 201);
});

async function findUser(orgId: string, id: string) {
  const found = unwrap(await db().from("profiles").select("id, name").eq("id", id).eq("organization_id", orgId).maybeSingle());
  if (!found) throw notFound("User");
  return found;
}

users.put("/:id", async (c) => {
  const { user, orgId } = requireOrg(c, "org.users.manage");
  const { id } = await findUser(orgId, idParam(c, "id"));
  const b = await body(c);
  const changes: Record<string, unknown> = {};
  if ("name" in b) changes.name = text(b, "name");
  if ("orgRole" in b) changes.org_role = oneOf(b, "orgRole", ORG_ROLES);
  if ("isActive" in b) {
    if (typeof b.isActive !== "boolean") throw new ApiError(400, "isActive must be true or false");
    changes.is_active = b.isActive;
  }
  if (!Object.keys(changes).length) throw new ApiError(400, "Nothing to change");
  // Keeps at least one administrator in every organization.
  if (id === user.id && ("org_role" in changes || "is_active" in changes)) throw new ApiError(400, "You cannot change your own role or deactivate yourself");

  const updated = unwrap(await db().from("profiles").update({ ...changes, updated_at: new Date().toISOString() })
    .eq("id", id).eq("organization_id", orgId).select(USER_FIELDS).single());
  await logActivity({ orgId, userId: user.id, action: "updated", entity: "user", entityId: id, details: changes });
  return c.json({ data: updated });
});

users.delete("/:id", async (c) => {
  const { user, orgId } = requireOrg(c, "org.users.manage");
  const found = await findUser(orgId, idParam(c, "id"));
  if (found.id === user.id) throw new ApiError(400, "You cannot delete your own account");
  const { error } = await db().auth.admin.deleteUser(found.id);
  if (error) { // their name is on updates, approvals or logs that must be kept
    console.error(JSON.stringify({ event: "delete_user_failed", message: error.message }));
    throw new ApiError(409, "This person has recorded work, so their account cannot be deleted. Deactivate it instead.");
  }
  await logActivity({ orgId, userId: user.id, action: "deleted", entity: "user", entityId: found.id, details: { name: found.name } });
  return c.json({ success: true });
});

export default users;
