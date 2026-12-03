import { createClient } from "./supabase/server";
import { createAdminClient } from "./supabase/admin";
import type { SupabaseClient } from "@supabase/supabase-js";

// Returns the signed-in user (or null). getUser works via the cookie client even
// though DB writes through that client don't reliably carry the token — which is
// exactly why DB work below goes through the admin (service-role) client instead.
export async function getRequestUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
}

export type EditCheck = { ok: boolean; notFound?: boolean };

// Can this user edit this dataset? (owner, or shared with edit/admin.)
export async function userCanEdit(
  admin: SupabaseClient,
  datasetId: string,
  userId: string
): Promise<EditCheck> {
  const { data: ds } = await admin.from("datasets").select("owner_id").eq("id", datasetId).single();
  if (!ds) return { ok: false, notFound: true };
  if (ds.owner_id === userId) return { ok: true };
  const { data: sh } = await admin
    .from("dataset_shares")
    .select("permission")
    .eq("dataset_id", datasetId)
    .eq("shared_with", userId)
    .maybeSingle();
  return { ok: !!sh && ["edit", "admin"].includes(sh.permission) };
}
