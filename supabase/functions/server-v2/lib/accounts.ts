import type { OrgRole } from "./access.ts";
import { db } from "./db.ts";
import { ApiError, unwrap } from "./http.ts";

export const USER_FIELDS = "id, name, email, org_role, is_active, avatar_url, created_at";

/** Creates a sign-in and its profile inside an organization, or nothing at all. */
export async function createOrgUser(input: { orgId: string; name: string; email: string; password: string; orgRole: OrgRole }) {
  const { data, error } = await db().auth.admin.createUser({
    email: input.email, password: input.password, email_confirm: true, user_metadata: { name: input.name },
  });
  if (error || !data.user) {
    if (error?.code === "email_exists" || /already.*regist/i.test(error?.message ?? "")) {
      throw new ApiError(409, "An account with this email already exists");
    }
    if (error?.code === "weak_password") throw new ApiError(400, "That password is too easy to guess. Choose a stronger one.");
    throw new Error(`create user: ${error?.message}`);
  }
  try {
    // The sign-up trigger made a bare profile; the organization is set only here.
    const profile = unwrap(await db().from("profiles")
      .update({ organization_id: input.orgId, org_role: input.orgRole, updated_at: new Date().toISOString() })
      .eq("id", data.user.id).select(USER_FIELDS).maybeSingle());
    if (!profile) throw new Error("create user: profile was not created");
    return profile;
  } catch (e) {
    await db().auth.admin.deleteUser(data.user.id);
    throw e;
  }
}
