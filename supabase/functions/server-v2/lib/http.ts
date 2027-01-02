import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An error whose message is safe to show to the user. */
export class ApiError extends Error {
  constructor(readonly status: ContentfulStatusCode, message: string, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

export const notFound = (what: string) => new ApiError(404, `${what} not found`);
export const forbidden = () => new ApiError(403, "You do not have permission to do this");

export function onError(err: Error, c: Context) {
  if (err instanceof ApiError) return c.json({ error: err.message }, err.status, err.headers);
  // Details go to the log, never to the caller.
  console.error(JSON.stringify({ event: "unhandled_error", method: c.req.method, path: c.req.path, message: err.message }));
  return c.json({ error: "Something went wrong. Please try again." }, 500);
}

type DbError = { code?: string; message: string };

/** Errors raised on purpose by our database functions, by SQLSTATE. */
const DB_STATUS: Record<string, ContentfulStatusCode> = {
  P0002: 404,
  P0003: 403, P0006: 403,
  P0005: 400, PR001: 400, PR002: 400, PR004: 400, "22023": 400,
  PR003: 409,
};

/** Returns the data of a Supabase call, or throws. */
export function unwrap<T>(result: { data: T; error: DbError | null }): NonNullable<T> {
  if (result.error) throw toError(result.error);
  return result.data as NonNullable<T>;
}

export function toError(error: DbError): Error {
  const status = error.code ? DB_STATUS[error.code] : undefined;
  return status ? new ApiError(status, error.message) : new Error(`database: ${error.code ?? ""} ${error.message}`);
}
