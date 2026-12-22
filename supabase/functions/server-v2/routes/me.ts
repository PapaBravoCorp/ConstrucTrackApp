import { Hono } from "hono";
import { type AppEnv } from "../lib/access.ts";
import { db } from "../lib/db.ts";
import { unwrap } from "../lib/http.ts";

const me = new Hono<AppEnv>();

// GET /me — who am I, where do I belong, what may I do (S-11)
me.get("/", async (c) => {
  const u = c.get("user");
  const projects = unwrap(await db().from("project_assignments").select("project_id, role").eq("user_id", u.id));
  return c.json({
    data: {
      id: u.id, name: u.name, email: u.email,
      is_platform_admin: u.isPlatformAdmin,
      organization: u.organization,
      org_role: u.orgRole,
      capabilities: [...u.can].sort(),
      project_roles: projects,
    },
  });
});

export default me;
