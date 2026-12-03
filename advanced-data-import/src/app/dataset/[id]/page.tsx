import { redirect, notFound } from "next/navigation";
import { getRequestUser } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import TopBar from "@/components/TopBar";
import DatasetView from "@/components/DatasetView";
import type { Column, Permission } from "@/lib/types";

export const dynamic = "force-dynamic";

export default async function DatasetPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getRequestUser();
  if (!user) redirect("/login");

  const admin = createAdminClient();
  // select("*") so a dataset still opens even if an optional column from a later
  // migration (e.g. public_access) hasn't been added yet — avoids a silent 404.
  const { data: dsRow } = await admin.from("datasets").select("*").eq("id", id).single();
  if (!dsRow) notFound();
  const ds = dsRow as any;

  let permission: Permission = "view";
  if (ds.owner_id === user.id) {
    permission = "owner";
  } else {
    const { data: share } = await admin
      .from("dataset_shares")
      .select("permission")
      .eq("dataset_id", id)
      .eq("shared_with", user.id)
      .maybeSingle();
    if (share) {
      permission = share.permission as Permission;
    } else if (ds.public_access === "edit" || ds.public_access === "view") {
      permission = ds.public_access as Permission; // anyone-signed-in access
    } else {
      notFound(); // no access
    }
  }

  return (
    <div className="h-screen flex flex-col overflow-hidden">
      <TopBar email={user.email ?? ""} />
      <DatasetView
        datasetId={ds.id}
        name={ds.name}
        columns={ds.columns as Column[]}
        permission={permission}
        initialRowCount={ds.row_count}
      />
    </div>
  );
}
