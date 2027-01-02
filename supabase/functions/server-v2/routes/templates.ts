import { type Context, Hono } from "hono";
import type { AppEnv } from "../lib/access.ts";
import { db } from "../lib/db.ts";
import { logActivity } from "../lib/events.ts";
import { ApiError, forbidden, notFound, toError, unwrap } from "../lib/http.ts";
import { body, idParam, integer, objectList, oneOf, text } from "../lib/input.ts";

// organization_id NULL = system template: everyone reads it, only the
// platform owner changes it. Others belong to one organization (R-8).
const templates = new Hono<AppEnv>();
const FIELDS = "id, name, project_type, phases, organization_id, created_at, updated_at";
const TYPES = ["Residential", "Commercial"] as const;

/** The owner (organization or null for system) of templates this user may write. */
function writableOwner(c: Context<AppEnv>): string | null {
  const user = c.get("user");
  if (user.can.has("platform.templates.manage")) return null;
  if (user.organization && user.can.has("org.templates.manage")) return user.organization.id;
  throw forbidden();
}

async function find(c: Context<AppEnv>) {
  const orgId = c.get("user").organization?.id ?? null;
  const t = unwrap(await db().from("templates").select(FIELDS).eq("id", idParam(c, "id")).maybeSingle());
  if (!t || (t.organization_id && t.organization_id !== orgId)) throw notFound("Template");
  return t;
}

function phases(b: Record<string, unknown>) {
  const result = objectList(b, "phases", 100).map((p) => ({ name: text(p, "name"), weight: integer(p, "weight", 0, 100) }));
  const total = result.reduce((sum, p) => sum + p.weight, 0);
  if (total !== 100) throw new ApiError(400, `Phase weights must add up to 100. They add up to ${total}.`);
  return result;
}

templates.get("/", async (c) => {
  const orgId = c.get("user").organization?.id;
  const query = db().from("templates").select(FIELDS).order("created_at", { ascending: false });
  return c.json({ data: unwrap(await (orgId ? query.or(`organization_id.is.null,organization_id.eq.${orgId}`) : query.is("organization_id", null))) });
});

templates.get("/:id", async (c) => c.json({ data: await find(c) }));

templates.post("/", async (c) => {
  const owner = writableOwner(c);
  const b = await body(c);
  const user = c.get("user");
  const t = unwrap(await db().from("templates").insert({
    organization_id: owner, created_by: user.id, name: text(b, "name"), project_type: oneOf(b, "projectType", TYPES), phases: phases(b),
  }).select(FIELDS).single());
  await logActivity({ orgId: owner, userId: user.id, action: "created", entity: "template", entityId: t.id, details: { name: t.name } });
  return c.json({ data: t }, 201);
});

async function findWritable(c: Context<AppEnv>) {
  const owner = writableOwner(c);
  const t = await find(c);
  if (t.organization_id !== owner) throw new ApiError(403, "Built-in templates cannot be changed. Create your own copy instead.");
  return { t, owner };
}

templates.put("/:id", async (c) => {
  const { t, owner } = await findWritable(c);
  const b = await body(c);
  const changes: Record<string, unknown> = {};
  if ("name" in b) changes.name = text(b, "name");
  if ("projectType" in b) changes.project_type = oneOf(b, "projectType", TYPES);
  if ("phases" in b) changes.phases = phases(b);
  if (!Object.keys(changes).length) throw new ApiError(400, "Nothing to change");
  const updated = unwrap(await db().from("templates").update({ ...changes, updated_at: new Date().toISOString() }).eq("id", t.id).select(FIELDS).single());
  await logActivity({ orgId: owner, userId: c.get("user").id, action: "updated", entity: "template", entityId: t.id, details: { fields: Object.keys(changes) } });
  return c.json({ data: updated });
});

templates.delete("/:id", async (c) => {
  const { t, owner } = await findWritable(c);
  const { error } = await db().from("templates").delete().eq("id", t.id);
  if (error?.code === "23503") throw new ApiError(409, "This template is used by a project, so it cannot be deleted.");
  if (error) throw toError(error);
  await logActivity({ orgId: owner, userId: c.get("user").id, action: "deleted", entity: "template", entityId: t.id, details: { name: t.name } });
  return c.json({ success: true });
});

export default templates;
