import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchSheetRows, SheetError } from "@/lib/sheets";

export const runtime = "nodejs";
export const maxDuration = 60;

// POST { url } -> { rows }
// Fetches + parses the whole sheet and returns the DATA rows (header excluded)
// as arrays. The browser then uploads them in small chunks — the same reliable
// path Excel uses — instead of us doing one giant insert loop in a single request.
export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const { url } = await req.json().catch(() => ({ url: undefined }));
  if (!url) return NextResponse.json({ error: "Missing sheet url." }, { status: 400 });

  try {
    const rows = await fetchSheetRows(url);
    return NextResponse.json({ rows: rows.slice(1) }); // data rows only
  } catch (e: any) {
    if (e instanceof SheetError) return NextResponse.json({ error: e.message, code: e.code }, { status: 400 });
    return NextResponse.json({ error: e?.message || "Couldn't read the sheet." }, { status: 400 });
  }
}
