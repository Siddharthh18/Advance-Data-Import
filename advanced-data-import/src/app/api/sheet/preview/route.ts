import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchSheetRows, SheetError } from "@/lib/sheets";
import { buildColumns, rowToObject, validateHeaders } from "@/lib/headers";

export const runtime = "nodejs";

// POST { url }  ->  { columns, previewRows, validation, rowCount, sourceRef }
export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const { url } = await req.json().catch(() => ({ url: undefined }));
  if (!url) return NextResponse.json({ error: "Paste a Google Sheets link." }, { status: 400 });

  try {
    const rows = await fetchSheetRows(url);
    const header = rows[0];
    const validation = validateHeaders(header);
    const columns = buildColumns(header);
    const previewRows = rows.slice(1, 31).map((r) => rowToObject(columns, r));
    return NextResponse.json({
      columns,
      previewRows,
      validation,
      rowCount: rows.length - 1,
      sourceRef: url,
    });
  } catch (e: any) {
    if (e instanceof SheetError) {
      return NextResponse.json({ error: e.message, code: e.code }, { status: 400 });
    }
    return NextResponse.json({ error: "Couldn't read that sheet. " + (e?.message || "") }, { status: 400 });
  }
}
