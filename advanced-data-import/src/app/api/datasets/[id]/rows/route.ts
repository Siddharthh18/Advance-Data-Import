import { NextResponse } from "next/server";
import { getRequestUser, userCanEdit } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getRequestUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const admin = createAdminClient();
  const perm = await userCanEdit(admin, id, user.id);
  if (perm.notFound) return NextResponse.json({ error: "Dataset not found." }, { status: 404 });
  if (!perm.ok) return NextResponse.json({ error: "You can't edit this dataset." }, { status: 403 });

  const { rows, startIndex } = await req.json().catch(() => ({ rows: null }));
  if (!Array.isArray(rows)) return NextResponse.json({ error: "rows must be an array." }, { status: 400 });

  const start = Number.isFinite(startIndex) ? startIndex : 0;
  const toInsert = rows.map((data: Record<string, string>, i: number) => ({
    dataset_id: id,
    row_index: start + i,
    data,
  }));

  const { error } = await admin.from("dataset_rows").insert(toInsert);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ inserted: rows.length });
}
