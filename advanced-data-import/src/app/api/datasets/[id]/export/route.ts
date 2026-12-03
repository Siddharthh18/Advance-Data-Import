import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Column } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// GET -> streams the whole dataset as a CSV download. Requires view access.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getRequestUser();
  if (!user) return new NextResponse("Please sign in.", { status: 401 });

  const admin = createAdminClient();
  const { data: ds } = await admin
    .from("datasets")
    .select("name,columns,owner_id")
    .eq("id", id)
    .single();
  if (!ds) return new NextResponse("Not found.", { status: 404 });

  if (ds.owner_id !== user.id) {
    const { data: sh } = await admin
      .from("dataset_shares")
      .select("permission")
      .eq("dataset_id", id)
      .eq("shared_with", user.id)
      .maybeSingle();
    if (!sh) return new NextResponse("No access.", { status: 403 });
  }

  const columns = ds.columns as Column[];
  const header = ["Status", ...columns.map((c) => c.label)];
  const PAGE = 1000;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enc = new TextEncoder();
      // BOM so Excel reads UTF-8 correctly
      controller.enqueue(enc.encode("\uFEFF" + header.map(csvCell).join(",") + "\r\n"));
      try {
        for (let from = 0; ; from += PAGE) {
          const { data, error } = await admin
            .from("dataset_rows")
            .select("data,status")
            .eq("dataset_id", id)
            .order("row_index", { ascending: true })
            .range(from, from + PAGE - 1);
          if (error) {
            controller.error(error);
            return;
          }
          if (!data || data.length === 0) break;
          let chunk = "";
          for (const r of data) {
            const cells = [r.status ?? "", ...columns.map((c) => (r.data as any)?.[c.key] ?? "")];
            chunk += cells.map(csvCell).join(",") + "\r\n";
          }
          controller.enqueue(enc.encode(chunk));
          if (data.length < PAGE) break;
        }
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
  });

  const filename = (ds.name || "dataset").replace(/[^a-z0-9._-]+/gi, "_") + ".csv";
  return new NextResponse(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
