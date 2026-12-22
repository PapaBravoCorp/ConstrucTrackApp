import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { serviceRoleKey, supabaseUrl } from "./config.ts";

let client: SupabaseClient | undefined;

/**
 * Service-role client. It bypasses row level security, so every route must
 * go through lib/access.ts before using it on project or organization data.
 */
export function db(): SupabaseClient {
  return client ??= createClient(supabaseUrl(), serviceRoleKey(), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
