import { Hono } from "hono";
import { appUrl } from "../lib/config.ts";
import { db } from "../lib/db.ts";
import { body, email } from "../lib/input.ts";
import { clientIp, rateLimit } from "../lib/rateLimit.ts";

const auth = new Hono();

// POST /auth/reset-password (S-13). The answer is the same whether or not
// the address has an account, so it cannot be used to look people up.
auth.post("/reset-password", async (c) => {
  const address = email(await body(c));
  await rateLimit("password-reset", `ip:${clientIp((n) => c.req.header(n)) ?? "unknown"}`);
  await rateLimit("password-reset", `email:${address}`);

  const site = appUrl();
  const { error } = await db().auth.resetPasswordForEmail(address, site ? { redirectTo: `${site}/update-password` } : undefined);
  if (error) console.error(JSON.stringify({ event: "password_reset_failed", status: error.status, message: error.message }));
  return c.json({ message: "If that address has an account, a reset link is on its way." });
});

export default auth;
