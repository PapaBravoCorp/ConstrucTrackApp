import { Hono } from "hono";
import { type AppEnv, requireOrg } from "../lib/access.ts";
import { db } from "../lib/db.ts";
import { unwrap } from "../lib/http.ts";
import { oneOf, queryInt } from "../lib/input.ts";

const activity = new Hono<AppEnv>();

// GET /activity — the organization's audit log
activity.get("/", async (c) => {
  const { orgId } = requireOrg(c, "org.activity.view");
  const limit = queryInt(c, "limit", 50, 200) || 50;
  const offset = queryInt(c, "offset", 0, 1_000_000);
  let query = db().from("activity_log")
    .select("id, user_id, action, entity_type, entity_id, details, created_at, user:profiles!activity_log_user_id_fkey(id, name, org_role)", { count: "exact" })
    .eq("organization_id", orgId).order("created_at", { ascending: false }).range(offset, offset + limit - 1);
  const entityType = c.req.query("entityType");
  if (entityType) query = query.eq("entity_type", oneOf({ entityType }, "entityType", ["project", "milestone", "user", "template", "organization"] as const));
  const result = await query;
  return c.json({ data: unwrap(result), total: result.count ?? 0 });
});

export default activity;
