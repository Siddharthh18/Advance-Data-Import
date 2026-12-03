import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

// POST { name, columns, sourceType, sourceRef } -> { id }
export async function POST(req: Request) {
  const user = await getRequestUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const { name, columns, sourceType, sourceRef } = body;
  if (!name || !Array.isArray(columns) || columns.length === 0) {
    return NextResponse.json({ error: "A name and at least one column are required." }, { status: 400 });
  }

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("datasets")
    .insert({
      owner_id: user.id, // forced to the verified user — can't be spoofed
      name: String(name).slice(0, 200),
      columns,
      source_type: sourceType === "google_sheet" ? "google_sheet" : "excel",
      source_ref: sourceRef ? String(sourceRef).slice(0, 2000) : null,
      row_count: 0,
    })
    .select("id")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ id: data.id });
}
