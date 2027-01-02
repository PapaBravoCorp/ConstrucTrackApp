import { db } from "./db.ts";
import { ApiError, unwrap } from "./http.ts";

const LIMITS = {
  transitions: { max: 20, seconds: 60 },
  uploads: { max: 30, seconds: 60 },
  "user-create": { max: 20, seconds: 3600 },
  "password-reset": { max: 5, seconds: 900 },
} as const;

/** Counts one attempt, atomically in the database, and refuses it once over the limit. */
export async function rateLimit(kind: keyof typeof LIMITS, key: string, audit?: { userId: string; path: string; ip?: string }) {
  const { max, seconds } = LIMITS[kind];
  const retryAfter = unwrap(await db().rpc("hit_rate_limit", {
    p_key: `${kind}:${key}`, p_max: max, p_window_seconds: seconds,
  })) as unknown as number;
  if (retryAfter > 0) {
    if (audit) {
      await db().from("security_audit_logs").insert({
        user_id: audit.userId, event_type: "RATE_LIMIT_429", endpoint: audit.path, ip_address: audit.ip ?? null, metadata: { kind },
      });
    }
    throw new ApiError(429, "Too many requests. Please wait a moment and try again.", { "Retry-After": String(retryAfter) });
  }
}

export const clientIp = (header: (name: string) => string | undefined) =>
  header("x-forwarded-for")?.split(",")[0].trim() || undefined;
