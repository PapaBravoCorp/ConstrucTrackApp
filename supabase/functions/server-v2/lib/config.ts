const env = (name: string) => Deno.env.get(name)?.trim() || undefined;

export const supabaseUrl = () => env("SUPABASE_URL") ?? "";
export const serviceRoleKey = () => env("SERVICE_ROLE_KEY") ?? env("SUPABASE_SERVICE_ROLE_KEY") ?? "";
export const cronSecret = () => env("CRON_SECRET");
/** Site address used in password-reset emails, e.g. https://construc-track-app.vercel.app */
export const appUrl = () => env("APP_URL");

const DEFAULT_ORIGINS = ["https://construc-track-app.vercel.app", "http://localhost:5173"];
// This project's own Vercel preview deployments.
const PREVIEW_ORIGIN = /^https:\/\/construc-track-[a-z0-9-]+-papabravo87s-projects\.vercel\.app$/;

/**
 * Which websites may call the API from a browser (S-8).
 * Setting ALLOWED_ORIGINS (comma separated) replaces the defaults AND turns
 * preview deployments off; do that for the real production project.
 */
export function allowedOrigin(origin: string): string | null {
  const configured = env("ALLOWED_ORIGINS");
  if (configured) return configured.split(",").map((o) => o.trim()).includes(origin) ? origin : null;
  return DEFAULT_ORIGINS.includes(origin) || PREVIEW_ORIGIN.test(origin) ? origin : null;
}
