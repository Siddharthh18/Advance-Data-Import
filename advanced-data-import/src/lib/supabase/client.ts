import { createBrowserClient } from "@supabase/ssr";

// Browser-side Supabase client. Uses the anon key; every request is subject to
// Row Level Security, so the key being public is fine.
export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );
}
