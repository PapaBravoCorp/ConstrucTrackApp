import type { Context } from "hono";
import { ApiError } from "./http.ts";

type Body = Record<string, unknown>;
const bad = (message: string) => new ApiError(400, message);

export async function body(c: Context): Promise<Body> {
  const value = await c.req.json().catch(() => null);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw bad("A JSON body is required");
  return value as Body;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** A path parameter that must be an ID. A malformed one is simply not found. */
export function idParam(c: Context, name: string): string {
  const value = c.req.param(name);
  if (!isUuid(value)) throw new ApiError(404, "Not found");
  return value;
}

export function uuid(b: Body, key: string): string {
  if (!isUuid(b[key])) throw bad(`${key} must be a valid ID`);
  return b[key];
}

export function text(b: Body, key: string, max = 200): string {
  const value = b[key];
  if (typeof value !== "string" || !value.trim()) throw bad(`${key} is required`);
  if (value.trim().length > max) throw bad(`${key} must be at most ${max} characters`);
  return value.trim();
}

export function optionalText(b: Body, key: string, max = 2000): string | null {
  return b[key] === undefined || b[key] === null || b[key] === "" ? null : text(b, key, max);
}

export function integer(b: Body, key: string, min: number, max: number): number {
  const value = b[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`${key} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function optionalNumber(b: Body, key: string, min: number, max: number): number | null {
  const value = b[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw bad(`${key} is not valid`);
  return value;
}

export function oneOf<T extends string>(b: Body, key: string, options: readonly T[]): T {
  if (!options.includes(b[key] as T)) throw bad(`${key} must be one of: ${options.join(", ")}`);
  return b[key] as T;
}

export function date(b: Body, key: string): string {
  const value = b[key];
  const valid = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
  if (!valid) throw bad(`${key} must be a date (YYYY-MM-DD)`);
  return value as string;
}

export function email(b: Body, key = "email"): string {
  const value = text(b, key, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw bad("A valid email address is required");
  return value;
}

export function password(b: Body, key = "password"): string {
  const value = b[key];
  // bcrypt, used by Supabase Auth, reads at most 72 bytes
  if (typeof value !== "string" || value.length < 8 || new TextEncoder().encode(value).length > 72) {
    throw bad("Password must be 8 to 72 characters");
  }
  return value;
}

export function list(b: Body, key: string, max: number): unknown[] {
  const value = b[key] ?? [];
  if (!Array.isArray(value) || value.length > max) throw bad(`${key} must be a list of at most ${max} items`);
  return value;
}

export function objectList(b: Body, key: string, max: number): Body[] {
  return list(b, key, max).map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw bad(`${key} contains an invalid item`);
    return item as Body;
  });
}

export function queryInt(c: Context, key: string, fallback: number, max: number): number {
  const value = Number.parseInt(c.req.query(key) ?? "", 10);
  return Number.isNaN(value) || value < 0 ? fallback : Math.min(value, max);
}
