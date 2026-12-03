import { createClient as createSbClient } from "@supabase/supabase-js";

// Service-role client that BYPASSES RLS. Used ONLY in server routes / server
// components for privileged database work (create dataset, insert rows, reads).
// Never import this into a client component — the key must stay on the server.
export function createAdminClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
  return createSbClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
