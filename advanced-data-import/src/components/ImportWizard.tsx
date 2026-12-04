"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { X, Link2, Upload, AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { buildColumns, rowToObject, validateHeaders, type Validation } from "@/lib/headers";
import type { Column } from "@/lib/types";

type Source = "google" | "excel";
type Step = "source" | "preview" | "committing";

type Prepared = {
  source: Source;
  name: string;
  sourceRef: string;
  columns: Column[];
  dataRows: unknown[][]; // array-of-arrays (Excel); empty for Google (server reads it)
  previewRows: Record<string, string>[];
  rowCount: number;
  validation: Validation;
};

const CHUNK = 2000;

export default function ImportWizard({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [step, setStep] = useState<Step>("source");
  const [source, setSource] = useState<Source>("excel");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [name, setName] = useState("");
  const [progress, setProgress] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  // ---- Excel: parse entirely in the browser ---------------------------------
  async function onFile(file: File) {
    setError(null);
    setBusy(true);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: "" }) as unknown[][];
      if (aoa.length === 0) throw new Error("That file has no rows.");
      const header = aoa[0];
      const columns = buildColumns(header);
      const dataRows = aoa.slice(1);
      const validation = validateHeaders(header);
      const previewRows = dataRows.slice(0, 30).map((r) => rowToObject(columns, r));
      const nm = file.name.replace(/\.(xlsx|xls|xlsm|csv|tsv)$/i, "");
      setPrepared({ source: "excel", name: nm, sourceRef: file.name, columns, dataRows, previewRows, rowCount: dataRows.length, validation });
      setName(nm);
      setStep("preview");
    } catch (e: any) {
      setError(e?.message || "Couldn't read that file.");
    } finally {
      setBusy(false);
    }
  }

  // ---- Google Sheet: server fetches a preview --------------------------------
  async function loadSheetPreview() {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/sheet/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Couldn't read that sheet.");
      const nm = "Imported sheet";
      setPrepared({
        source: "google",
        name: nm,
        sourceRef: url,
        columns: json.columns,
        dataRows: [],
        previewRows: json.previewRows,
        rowCount: json.rowCount,
        validation: json.validation,
      });
      setName(nm);
      setStep("preview");
    } catch (e: any) {
      setError(e?.message || "Couldn't read that sheet.");
    } finally {
      setBusy(false);
    }
  }

  // ---- Commit: create dataset, then load the rows ---------------------------
  async function commit() {
    if (!prepared) return;
    setError(null);
    setStep("committing");
    setProgress(0);
    try {
      const createRes = await fetch("/api/datasets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || "Untitled dataset",
          columns: prepared.columns,
          sourceType: prepared.source === "google" ? "google_sheet" : "excel",
          sourceRef: prepared.sourceRef,
        }),
      });
      const createText = await createRes.text();
      let created: any = {};
      try {
        created = JSON.parse(createText);
      } catch {
        // non-JSON response (e.g. a server error page) — surface it
        throw new Error(`Create failed (HTTP ${createRes.status}). Server said: ${createText.slice(0, 300)}`);
      }
      if (!createRes.ok) throw new Error(created.error || `Create failed (HTTP ${createRes.status}).`);
      const id = created.id as string;
      if (!id) {
        throw new Error(
          "The server created the dataset but returned no id. This almost always means a Supabase setup mismatch — make sure schema.sql, update.sql, update2.sql and update3.sql have all been run on the project your keys point to, and that SUPABASE_SERVICE_ROLE_KEY, NEXT_PUBLIC_SUPABASE_URL and the anon key are all from that same project."
        );
      }

      // Get the data rows to upload. Excel is already parsed in the browser;
      // for a Google Sheet, fetch the rows from the server (one quick read),
      // then BOTH paths upload in small chunks — reliable for very large sheets.
      let dataRows: unknown[][] = prepared.dataRows;
      if (prepared.source === "google") {
        setProgress(4);
        const res = await fetch("/api/sheet/fetch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: prepared.sourceRef }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || "Couldn't read the sheet.");
        dataRows = (j.rows ?? []) as unknown[][];
      }

      const total = dataRows.length;
      // Upload chunks through a small concurrency pool instead of strictly one
      // at a time — on 82k rows that's ~40 round-trips, and sending a few at
      // once cuts the wall-clock time a lot while staying gentle on the DB.
      // Each chunk carries its own startIndex, so order doesn't depend on
      // which finishes first.
      const starts: number[] = [];
      for (let i = 0; i < total; i += CHUNK) starts.push(i);
      const CONCURRENCY = 4;
      let uploaded = 0;
      let cursor = 0;
      const uploadOne = async (start: number) => {
        const batch = dataRows.slice(start, start + CHUNK).map((r) => rowToObject(prepared.columns, r as unknown[]));
        const res = await fetch(`/api/datasets/${id}/rows`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rows: batch, startIndex: start }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || "Importing rows failed.");
        uploaded += batch.length;
        setProgress(total === 0 ? 100 : Math.max(5, Math.round((uploaded / total) * 100)));
      };
      const worker = async () => {
        while (cursor < starts.length) {
          const start = starts[cursor++];
          await uploadOne(start);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, starts.length) }, worker));
      // record the final count
      const supabase = createClient();
      await supabase.from("datasets").update({ row_count: total }).eq("id", id);

      router.push(`/dataset/${id}`);
    } catch (e: any) {
      setError(e?.message || "Import failed.");
      setStep("preview");
    }
  }

  const v = prepared?.validation;
  const canProceed = !!prepared && (v?.ok ?? false);

  return (
    <div className="fixed inset-0 z-40 bg-slate-900/40 backdrop-blur-sm grid place-items-center p-4">
      <div className="w-full max-w-3xl rounded-2xl bg-white shadow-xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="font-semibold">Import a sheet</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X size={18} />
          </button>
        </div>

        <div className="overflow-auto p-5">
          {step === "source" && (
            <div>
              <div className="grid grid-cols-2 gap-3">
                <SourceTab active={source === "excel"} onClick={() => setSource("excel")} icon={<Upload size={16} />} label="Excel file" hint=".xlsx, .xls, .csv" />
                <SourceTab active={source === "google"} onClick={() => setSource("google")} icon={<Link2 size={16} />} label="Google Sheet" hint="paste a share link" />
              </div>

              {source === "excel" ? (
                <div className="mt-5">
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".xlsx,.xls,.xlsm,.csv,.tsv"
                    className="hidden"
                    onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
                  />
                  <button
                    onClick={() => fileRef.current?.click()}
                    disabled={busy}
                    className="w-full rounded-xl border-2 border-dashed border-slate-300 py-12 text-center hover:border-indigo-400 hover:bg-indigo-50/40 disabled:opacity-60"
                  >
                    {busy ? (
                      <span className="inline-flex items-center gap-2 text-slate-600">
                        <Loader2 className="animate-spin" size={18} /> Reading file…
                      </span>
                    ) : (
                      <>
                        <Upload className="mx-auto text-slate-400" size={28} />
                        <span className="mt-2 block text-sm font-medium">Choose an Excel or CSV file</span>
                        <span className="text-xs text-slate-400">The first row must be your column headers</span>
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="mt-5">
                  <label className="text-sm font-medium">Google Sheets link</label>
                  <div className="mt-2 flex gap-2">
                    <input
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://docs.google.com/spreadsheets/d/…"
                      className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                    />
                    <button
                      onClick={loadSheetPreview}
                      disabled={busy || !url}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                    >
                      {busy ? "Loading…" : "Load preview"}
                    </button>
                  </div>
                  <p className="mt-2 text-xs text-slate-400">
                    Set the sheet's access to “Anyone with the link” first, or you'll see an access error.
                  </p>
                </div>
              )}

              {error && <ErrorBox message={error} />}
            </div>
          )}

          {step === "preview" && prepared && (
            <div>
              <label className="text-sm font-medium">Dataset name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />

              {/* validation */}
              {v && !v.ok && (
                <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3">
                  {v.errors.map((e, i) => (
                    <p key={i} className="flex items-start gap-2 text-sm text-red-700">
                      <AlertTriangle size={15} className="mt-0.5 shrink-0" /> {e}
                    </p>
                  ))}
                </div>
              )}
              {v && v.ok && (
                <p className="mt-4 flex items-center gap-2 text-sm text-emerald-700">
                  <CheckCircle2 size={15} /> Headers look good. {prepared.rowCount.toLocaleString()} rows ·{" "}
                  {prepared.columns.length} columns.
                </p>
              )}
              {v && v.warnings.length > 0 && (
                <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3">
                  {v.warnings.map((w, i) => (
                    <p key={i} className="text-sm text-amber-700">
                      {w}
                    </p>
                  ))}
                </div>
              )}

              {/* preview table */}
              <p className="mt-5 mb-2 text-xs font-medium uppercase tracking-wide text-slate-400">
                Preview · first {prepared.previewRows.length} rows
              </p>
              <div className="grid-scroll overflow-auto rounded-lg border border-slate-200">
                <table className="min-w-full text-sm">
                  <thead className="bg-slate-50">
                    <tr>
                      {prepared.columns.map((c) => (
                        <th key={c.key} className="whitespace-nowrap px-3 py-2 text-left font-medium text-slate-600 border-b border-slate-200">
                          {c.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {prepared.previewRows.map((r, i) => (
                      <tr key={i} className="odd:bg-white even:bg-slate-50/50">
                        {prepared.columns.map((c) => (
                          <td key={c.key} className="whitespace-nowrap px-3 py-1.5 text-slate-700 border-b border-slate-100 max-w-[220px] truncate">
                            {r[c.key]}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {error && <ErrorBox message={error} />}
            </div>
          )}

          {step === "committing" && (
            <div className="py-10 text-center">
              <Loader2 className="mx-auto animate-spin text-indigo-600" size={28} />
              <p className="mt-4 text-sm font-medium">Importing to your database…</p>
              <div className="mx-auto mt-4 h-2 w-64 overflow-hidden rounded-full bg-slate-100">
                <div className="h-full bg-indigo-600 transition-all" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-2 text-xs text-slate-400 tabular">{progress}%</p>
            </div>
          )}
        </div>

        {/* footer */}
        {step === "preview" && (
          <div className="flex items-center justify-between border-t border-slate-200 px-5 py-4">
            <button onClick={() => { setStep("source"); setError(null); }} className="text-sm text-slate-600 hover:text-slate-900">
              Back
            </button>
            <button
              onClick={commit}
              disabled={!canProceed}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              Import {prepared?.rowCount.toLocaleString()} rows
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function SourceTab({ active, onClick, icon, label, hint }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; hint: string }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-xl border p-4 text-left transition ${
        active ? "border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-200" : "border-slate-200 hover:border-slate-300"
      }`}
    >
      <span className="inline-flex items-center gap-2 font-medium">
        {icon} {label}
      </span>
      <span className="mt-1 block text-xs text-slate-400">{hint}</span>
    </button>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
      <AlertTriangle size={15} className="mt-0.5 shrink-0" /> {message}
    </div>
  );
}
