"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus, FileSpreadsheet, Users, ArrowRight, Trash2, Loader2, AlertTriangle, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import ImportWizard from "./ImportWizard";

type DatasetRow = {
  id: string;
  name: string;
  source_type: string;
  row_count: number;
  created_at: string;
  owner_id: string;
};

export default function Dashboard({
  initialDatasets,
  userId,
}: {
  initialDatasets: DatasetRow[];
  userId: string;
}) {
  const [importing, setImporting] = useState(false);
  const [datasets, setDatasets] = useState<DatasetRow[]>(initialDatasets);
  const [confirmDel, setConfirmDel] = useState<DatasetRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function doDelete(d: DatasetRow) {
    setDeleting(true);
    const supabase = createClient();
    // Use the server-side function (raises the statement timeout) so deleting a
    // sheet with tens of thousands of rows doesn't time out.
    const { error } = await supabase.rpc("delete_dataset", { p_dataset_id: d.id });
    setDeleting(false);
    if (error) {
      alert("Couldn't delete: " + error.message);
      return;
    }
    setDatasets((list) => list.filter((x) => x.id !== d.id));
    setConfirmDel(null);
  }

  return (
    <main className="mx-auto max-w-[1400px] px-4 py-8">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Your datasets</h1>
          <p className="mt-1 text-sm text-slate-500">Import a sheet, review it, and collaborate on fixes.</p>
        </div>
        <button
          onClick={() => setImporting(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-indigo-700"
        >
          <Plus size={16} /> Import a sheet
        </button>
      </div>

      {datasets.length === 0 ? (
        <div className="mt-10 rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
          <FileSpreadsheet className="mx-auto text-slate-300" size={40} />
          <h2 className="mt-4 font-medium">No datasets yet</h2>
          <p className="mt-1 text-sm text-slate-500">Start by importing an Excel file or a Google Sheet.</p>
          <button
            onClick={() => setImporting(true)}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            <Plus size={16} /> Import a sheet
          </button>
        </div>
      ) : (
        <ul className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {datasets.map((d) => (
            <li key={d.id} className="relative">
              <Link
                href={`/dataset/${d.id}`}
                className="group block rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-indigo-300 hover:shadow"
              >
                <div className="flex items-center justify-between">
                  <span className="grid place-items-center w-9 h-9 rounded-lg bg-indigo-50 text-indigo-600">
                    <FileSpreadsheet size={18} />
                  </span>
                  {d.owner_id !== userId && (
                    <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                      <Users size={13} /> shared
                    </span>
                  )}
                </div>
                <h3 className="mt-3 font-medium leading-snug line-clamp-2 pr-6">{d.name}</h3>
                <p className="mt-1 text-sm text-slate-500 tabular">
                  {d.row_count.toLocaleString()} rows · {d.source_type === "google_sheet" ? "Google Sheet" : "Excel"}
                </p>
                <span className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-indigo-600 opacity-0 transition group-hover:opacity-100">
                  Open <ArrowRight size={14} />
                </span>
              </Link>

              {/* owner-only delete (sibling of the Link so it doesn't navigate) */}
              {d.owner_id === userId && (
                <button
                  onClick={() => setConfirmDel(d)}
                  className="absolute right-3 top-3 z-10 rounded-lg p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                  title="Delete this dataset"
                >
                  <Trash2 size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {importing && <ImportWizard onClose={() => setImporting(false)} />}

      {/* delete confirmation */}
      {confirmDel && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="font-semibold">Delete dataset</h2>
              <button onClick={() => !deleting && setConfirmDel(null)} className="text-slate-400 hover:text-slate-700">
                <X size={18} />
              </button>
            </div>
            <div className="p-5">
              <div className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-3">
                <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
                <p className="text-sm text-red-700">
                  This permanently deletes <span className="font-semibold">{confirmDel.name}</span> and all of its{" "}
                  {confirmDel.row_count.toLocaleString()} rows, plus its notes, shares, and rules. This cannot be undone.
                </p>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  onClick={() => setConfirmDel(null)}
                  disabled={deleting}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  onClick={() => doDelete(confirmDel)}
                  disabled={deleting}
                  className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-60"
                >
                  {deleting ? <Loader2 size={15} className="animate-spin" /> : <Trash2 size={15} />}
                  {deleting ? "Deleting…" : "Delete permanently"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
