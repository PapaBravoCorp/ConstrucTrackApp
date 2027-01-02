/**
 * Stand-in for the Supabase gateway: /rest/v1 goes to a real PostgREST,
 * /auth/v1 is a small imitation of Supabase Auth backed by auth.users.
 * A session token here is simply "token-<user id>".
 */
import postgres from "npm:postgres@3.4.5";

export const sql = postgres(Deno.env.get("TEST_DATABASE_URL")!, { onnotice: () => {}, max: 4 });
export const sentResets: { email: string; redirect: string | null }[] = [];
const postgrest = Deno.env.get("TEST_POSTGREST_URL")!;
const json = (value: unknown, status = 200) => Response.json(value, { status });

export function startGateway(port: number) {
  return Deno.serve({ port, onListen: () => {} }, async (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/rest/v1")) {
      const headers = new Headers(req.headers);
      headers.delete("host");
      const res = await fetch(postgrest + url.pathname.slice("/rest/v1".length) + url.search, {
        method: req.method, headers, body: req.body ? await req.arrayBuffer() : undefined,
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    const path = url.pathname.replace("/auth/v1", "");
    if (path === "/user") {
      const id = /^Bearer token-([0-9a-f-]{36})$/.exec(req.headers.get("Authorization") ?? "")?.[1];
      const [user] = id ? await sql`SELECT id, email FROM auth.users WHERE id = ${id}` : [];
      return user ? json({ ...user, aud: "authenticated" }) : json({ code: 403, error_code: "bad_jwt", msg: "invalid JWT" }, 403);
    }
    if (path === "/admin/users" && req.method === "POST") {
      const b = await req.json();
      const [taken] = await sql`SELECT 1 FROM auth.users WHERE email = ${b.email}`;
      if (taken) return json({ code: 422, error_code: "email_exists", msg: "A user with this email address has already been registered" }, 422);
      const id = crypto.randomUUID();
      await sql`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES (${id}, ${b.email}, ${sql.json(b.user_metadata ?? {})})`;
      return json({ id, email: b.email, aud: "authenticated" });
    }
    const del = /^\/admin\/users\/([0-9a-f-]{36})$/.exec(path);
    if (del && req.method === "DELETE") {
      try {
        await sql`DELETE FROM auth.users WHERE id = ${del[1]}`;
        return json({});
      } catch {
        return json({ code: 500, error_code: "unexpected_failure", msg: "Database error deleting user" }, 500);
      }
    }
    if (path === "/recover") {
      sentResets.push({ email: (await req.json()).email, redirect: url.searchParams.get("redirect_to") });
      return json({});
    }
    return json({ msg: `gateway: ${req.method} ${url.pathname}` }, 501);
  });
}
