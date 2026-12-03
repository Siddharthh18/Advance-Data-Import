import { redirect } from "next/navigation";
import { getRequestUser } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import TopBar from "@/components/TopBar";
import Dashboard from "@/components/Dashboard";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const user = await getRequestUser();
  if (!user) redirect("/login");

  const admin = createAdminClient();
  // select("*") so a pending migration (public_access column) can't break the list
  const { data: owned } = await admin.from("datasets").select("*").eq("owner_id", user.id);
  const { data: shares } = await admin.from("dataset_shares").select("dataset_id").eq("shared_with", user.id);
  const sharedIds = (shares ?? []).map((s) => s.dataset_id);

  let shared: any[] = [];
  if (sharedIds.length) {
    const { data } = await admin.from("datasets").select("*").in("id", sharedIds);
    shared = data ?? [];
  }

  // datasets shared with "anyone signed in" are visible to every user.
  // If the public_access column doesn't exist yet, this just returns nothing.
  const { data: pub } = await admin.from("datasets").select("*").not("public_access", "is", null);

  // merge + de-dupe by id
  const byId = new Map<string, any>();
  for (const d of [...(owned ?? []), ...shared, ...(pub ?? [])]) byId.set(d.id, d);
  const datasets = [...byId.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

  return (
    <div className="min-h-screen">
      <TopBar email={user.email ?? ""} />
      <Dashboard initialDatasets={datasets} userId={user.id} />
    </div>
  );
}
