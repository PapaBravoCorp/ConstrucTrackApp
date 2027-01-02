import { Hono } from "hono";
import { cors } from "hono/cors";
import { requireUser, type AppEnv } from "./lib/access.ts";
import { allowedOrigin } from "./lib/config.ts";
import { ApiError, onError } from "./lib/http.ts";
import activity from "./routes/activity.ts";
import auth from "./routes/auth.ts";
import cron from "./routes/cron.ts";
import me from "./routes/me.ts";
import milestones from "./routes/milestones.ts";
import notifications from "./routes/notifications.ts";
import platform from "./routes/platform.ts";
import projects from "./routes/projects.ts";
import templates from "./routes/templates.ts";
import users from "./routes/users.ts";

export function createApp() {
  // Supabase prefixes every request path with the function name.
  const app = new Hono<AppEnv>().basePath("/server-v2");

  app.onError(onError);
  app.notFound(() => { throw new ApiError(404, "Not found"); });

  app.use("*", cors({
    origin: (origin) => allowedOrigin(origin),
    allowHeaders: ["Content-Type", "Authorization", "apikey", "x-client-info"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    exposeHeaders: ["Retry-After"],
    maxAge: 600,
  }));

  // No session
  app.get("/health", (c) => c.json({ status: "ok", version: "v2" }));
  app.route("/auth", auth);
  app.route("/cron", cron); // guarded by its own secret

  // Session required for everything under /api
  app.use("/api/*", requireUser);
  app.route("/api/me", me);
  app.route("/api/projects", projects);
  app.route("/api/milestones", milestones);
  app.route("/api/users", users);
  app.route("/api/templates", templates);
  app.route("/api/notifications", notifications);
  app.route("/api/activity", activity);
  app.route("/api/platform", platform);

  return app;
}
