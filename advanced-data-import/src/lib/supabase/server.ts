import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

// Server-side client (Server Components, Route Handlers). Reads the signed-in
// user from cookies, so all queries run AS THAT USER under RLS.
export async function createClient() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(list: { name: string; value: string; options?: any }[]) {
          try {
            list.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // called from a Server Component where cookies can't be set — ignore
          }
        },
      },
    }
  );
}
