import { NextResponse } from "next/server";
import { getRequestUser, userCanEdit } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { fetchSheetRows, SheetError } from "@/lib/sheets";
import { rowToObject } from "@/lib/headers";
import type { Column } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getRequestUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const admin = createAdminClient();
  const perm = await userCanEdit(admin, id, user.id);
  if (perm.notFound) return NextResponse.json({ error: "Dataset not found." }, { status: 404 });
  if (!perm.ok) return NextResponse.json({ error: "You can't edit this dataset." }, { status: 403 });

  const { url } = await req.json().catch(() => ({ url: undefined }));
  if (!url) return NextResponse.json({ error: "Missing sheet url." }, { status: 400 });

  const { data: ds } = await admin.from("datasets").select("columns").eq("id", id).single();
  if (!ds) return NextResponse.json({ error: "Dataset not found." }, { status: 404 });
  const columns = ds.columns as Column[];

  const batchSize = 2000;
  let inserted = 0;
  try {
    const rows = await fetchSheetRows(url);
    const dataRows = rows.slice(1);
    for (let i = 0; i < dataRows.length; i += batchSize) {
      const chunk = dataRows.slice(i, i + batchSize).map((r, j) => ({
        dataset_id: id,
        row_index: i + j,
        data: rowToObject(columns, r),
      }));
      const { error } = await admin.from("dataset_rows").insert(chunk);
      if (error) return NextResponse.json({ error: error.message, inserted }, { status: 400 });
      inserted += chunk.length;
    }
    await admin.from("datasets").update({ row_count: inserted }).eq("id", id);
    return NextResponse.json({ inserted });
  } catch (e: any) {
    if (e instanceof SheetError) return NextResponse.json({ error: e.message, code: e.code }, { status: 400 });
    return NextResponse.json({ error: e?.message || "Import failed." }, { status: 400 });
  }
}
