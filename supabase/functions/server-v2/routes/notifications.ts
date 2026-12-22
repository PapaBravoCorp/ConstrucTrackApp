import { Hono } from "hono";
import type { AppEnv } from "../lib/access.ts";
import { db } from "../lib/db.ts";
import { toError, unwrap } from "../lib/http.ts";
import { idParam } from "../lib/input.ts";

// Always limited to the signed-in user's own rows.
const notifications = new Hono<AppEnv>();
const FIELDS = "id, user_id, title, body, type, reference_id, is_read, created_at";

notifications.get("/", async (c) => {
  const { id } = c.get("user");
  const [rows, unread] = await Promise.all([
    db().from("notifications").select(FIELDS).eq("user_id", id).order("created_at", { ascending: false }).limit(50),
    db().from("notifications").select("id", { count: "exact", head: true }).eq("user_id", id).eq("is_read", false),
  ]);
  return c.json({ data: unwrap(rows), unreadCount: unread.count ?? 0 });
});

// Before "/:id/read", so that "read-all" is not taken for an ID.
notifications.put("/read-all", async (c) => {
  const { error } = await db().from("notifications").update({ is_read: true }).eq("user_id", c.get("user").id).eq("is_read", false);
  if (error) throw toError(error);
  return c.json({ success: true });
});

notifications.put("/:id/read", async (c) => {
  const { error } = await db().from("notifications").update({ is_read: true }).eq("id", idParam(c, "id")).eq("user_id", c.get("user").id);
  if (error) throw toError(error);
  return c.json({ success: true });
});

export default notifications;
