import { Hono } from "hono";
import { type AppEnv, requirePlatform } from "../lib/access.ts";
import { createOrgUser, USER_FIELDS } from "../lib/accounts.ts";
import { db } from "../lib/db.ts";
import { logActivity } from "../lib/events.ts";
import { ApiError, notFound, unwrap } from "../lib/http.ts";
import { body, email, idParam, objectList, oneOf, password, text } from "../lib/input.ts";

// The platform owner manages organizations and their first administrators.
// Nothing here returns project data (R-6): only counts.
const platform = new Hono<AppEnv>();
const ORG = "id, name, status, created_at";

platform.get("/organizations", async (c) => {
  requirePlatform(c, "platform.stats.view");
  const orgs = unwrap(await db().from("organizations").select(`${ORG}, users:profiles!profiles_organization_id_fkey(count), projects(count)`).order("created_at"));
  return c.json({ data: orgs.map((o) => ({ ...o, users: o.users[0].count, projects: o.projects[0].count })) });
});

// Creating an organization without someone to run it would lock everyone out,
// so the first administrator is part of the same request.
platform.post("/organizations", async (c) => {
  const user = requirePlatform(c, "platform.orgs.manage");
  const b = await body(c);
  const name = text(b, "name");
  const [admin] = objectList({ admin: [b.admin] }, "admin", 1);
  const person = { name: text(admin, "name"), email: email(admin), password: password(admin), orgRole: "org_admin" as const };

  const org = unwrap(await db().from("organizations").insert({ name }).select(ORG).single());
  let created;
  try {
    created = await createOrgUser({ orgId: org.id, ...person });
  } catch (e) {
    await db().from("organizations").delete().eq("id", org.id);
    throw e;
  }
  await logActivity({ orgId: org.id, userId: user.id, action: "created", entity: "organization", entityId: org.id, details: { name } });
  return c.json({ data: { ...org, admin: created } }, 201);
});

async function findOrg(id: string) {
  const org = unwrap(await db().from("organizations").select(ORG).eq("id", id).maybeSingle());
  if (!org) throw notFound("Organization");
  return org;
}

platform.put("/organizations/:id", async (c) => {
  const user = requirePlatform(c, "platform.orgs.manage");
  const { id } = await findOrg(idParam(c, "id"));
  const b = await body(c);
  const changes: Record<string, string> = {};
  if ("name" in b) changes.name = text(b, "name");
  if ("status" in b) changes.status = oneOf(b, "status", ["active", "suspended"] as const);
  if (!Object.keys(changes).length) throw new ApiError(400, "Nothing to change");
  const org = unwrap(await db().from("organizations").update(changes).eq("id", id).select(ORG).single());
  await logActivity({ orgId: id, userId: user.id, action: "updated", entity: "organization", entityId: id, details: changes });
  return c.json({ data: org });
});

platform.get("/organizations/:id/admins", async (c) => {
  requirePlatform(c, "platform.orgs.manage");
  const { id } = await findOrg(idParam(c, "id"));
  return c.json({ data: unwrap(await db().from("profiles").select(USER_FIELDS).eq("organization_id", id).eq("org_role", "org_admin").order("created_at")) });
});

platform.post("/organizations/:id/admins", async (c) => {
  const user = requirePlatform(c, "platform.orgs.manage");
  const { id } = await findOrg(idParam(c, "id"));
  const b = await body(c);
  const created = await createOrgUser({ orgId: id, name: text(b, "name"), email: email(b), password: password(b), orgRole: "org_admin" });
  await logActivity({ orgId: id, userId: user.id, action: "created", entity: "user", entityId: created.id, details: { email: created.email, org_role: "org_admin" } });
  return c.json({ data: created }, 201);
});

export default platform;
