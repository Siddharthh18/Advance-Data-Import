"use client";

import { useEffect, useMemo, useState } from "react";
import { Wand2, X, Loader2, Play, Eye, AlertTriangle, Check, Save } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import type { Column } from "@/lib/types";
import { detectFields, parsePrefixTable, type ItemGroupFields as Fields } from "@/lib/itemGroup";

/**
 * "New Item Group" generator (developer / owner feature).
 *
 * Reproduces the Google Sheets formula server-side so it runs over the whole
 * sheet at once (82k rows in one statement), instead of per-row or through the
 * AI assistant. You map which column plays each role, paste the PREFIX -> group
 * lookup (the old 'FG Prefix' tab), preview, then generate.
 *
 * Built-in special rules (same as the formula, always applied for FG rows):
 *   • code starts "LMR400"            -> "LMR Cable"
 *   • prefix "HMOE" + text has DIODE  -> "Overmolded Diode Matrix" (else "Overmolded electronics")
 *   • prefix "HMMC"                   -> "M series Overmolded"
 *   • Category has "BATTERY CABLE"    -> "Battery Cables"
 *   • "Harness" sub-type / HARNESSES category with a numeric code -> "Harness"
 *   • Category "KITS"                 -> "Kits"
 *   • Type "TL" -> "tools";  anything not FG or TL -> blank
 */

type Sample = { code: string; from: string; to: string };

const ROLES: { key: keyof Fields; label: string; required?: boolean; hint?: string }[] = [
  { key: "code", label: "Item Code", required: true, hint: "the prefix is read from the leading letters of this code" },
  { key: "type_main", label: "Type (RM, FG, TL, …)", required: true, hint: "only FG and TL rows get a group" },
  { key: "target", label: "New Item Group — write result here", required: true },
  { key: "prefix", label: "New Item Prefix — filled from the group" },
  { key: "name", label: "Item Name" },
  { key: "description", label: "Description", hint: "used only for the HMOE / DIODE rule" },
  { key: "category", label: "Category" },
  { key: "type_sub", label: 'Type (plain "Harness" column)' },
];

// Rebuild the editable table text from the two saved maps (fallback when the raw
// paste wasn't stored).
function mapsToText(prefixMap: Record<string, string>, groupPrefixMap: Record<string, string>): string {
  const groups = new Set<string>([...Object.values(prefixMap), ...Object.keys(groupPrefixMap)]);
  const currentFor = (g: string) =>
    Object.entries(prefixMap).find(([, grp]) => grp === g)?.[0] ?? "";
  return [...groups]
    .sort((a, b) => a.localeCompare(b))
    .map((g) => `${g}\t${currentFor(g)}\t${groupPrefixMap[g] ?? ""}`)
    .join("\n");
}

export default function ItemGroupPanel({
  datasetId,
  columns,
  canEdit,
  onClose,
  onDataChanged,
}: {
  datasetId: string;
  columns: Column[];
  canEdit: boolean;
  onClose: () => void;
  onDataChanged: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [fields, setFields] = useState<Fields>(() => detectFields(columns));
  const [mapText, setMapText] = useState("");
  const [onlyBlank, setOnlyBlank] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const [busy, setBusy] = useState<"" | "preview" | "apply">("");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ count: number; sample: Sample[] } | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);

  // load any saved config (table text + field mapping)
  useEffect(() => {
    supabase
      .from("datasets")
      .select("*")
      .eq("id", datasetId)
      .single()
      .then(({ data }) => {
        const saved = (data as any)?.item_group_fields as Partial<Fields> | null;
        const rawText = (data as any)?.prefix_table_text as string | null;
        const pMap = ((data as any)?.prefix_map ?? {}) as Record<string, string>;
        const gMap = ((data as any)?.group_prefix_map ?? {}) as Record<string, string>;
        if (saved && Object.values(saved).some(Boolean)) {
          setFields((f) => ({ ...f, ...saved }));
        }
        if (rawText && rawText.trim()) setMapText(rawText);
        else if (Object.keys(pMap).length || Object.keys(gMap).length) setMapText(mapsToText(pMap, gMap));
        setLoaded(true);
      });
  }, [supabase, datasetId]);

  const missing = ROLES.filter((r) => r.required && !fields[r.key]).map((r) => r.label);
  const { prefixMap, groupPrefixMap } = useMemo(() => parsePrefixTable(mapText), [mapText]);
  const mapCount = Object.keys(prefixMap).length;
  const groupCount = Object.keys(groupPrefixMap).length;

  // save the table (both derived maps + the raw text) and the column mapping
  async function persist() {
    await supabase.rpc("set_prefix_map", { p_dataset_id: datasetId, p_map: prefixMap, p_fields: fields });
    await supabase
      .from("datasets")
      .update({ group_prefix_map: groupPrefixMap, prefix_table_text: mapText })
      .eq("id", datasetId);
  }

  async function saveTable() {
    setError(null);
    setSaving(true);
    try {
      await persist();
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2500);
    } catch (e: any) {
      setError(e?.message || "Couldn't save the table.");
    } finally {
      setSaving(false);
    }
  }

  async function run(dryRun: boolean) {
    setError(null);
    setDone(null);
    if (missing.length) {
      setError(`Choose a column for: ${missing.join(", ")}.`);
      return;
    }
    setBusy(dryRun ? "preview" : "apply");
    try {
      if (!dryRun) await persist(); // save so it persists and can be re-run / used by the assistant
      const { data, error } = await supabase.rpc("generate_item_group", {
        p_dataset_id: datasetId,
        p_fields: fields,
        p_map: prefixMap,
        p_only_blank: onlyBlank,
        p_dry_run: dryRun,
      });
      if (error) throw error;
      const res = data as { count: number; sample: Sample[] };
      if (dryRun) {
        setPreview({ count: res.count, sample: res.sample || [] });
      } else {
        setDone(res.count);
        setPreview(null);
        onDataChanged();
      }
    } catch (e: any) {
      setError(e?.message || "Something went wrong.");
    } finally {
      setBusy("");
    }
  }

  const selectCls =
    "w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-100";

  return (
    <aside className="flex w-[440px] shrink-0 flex-col border-l border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <span className="inline-flex items-center gap-2 font-medium">
          <Wand2 size={16} className="text-indigo-600" /> Generate “New Item Group”
        </span>
        <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-4 py-4">
        <p className="text-sm text-slate-500">
          Fills the group column for every row using your formula logic — the leading letters of the Item Code look up a
          group, with the built-in rules for LMR400, HMOE, HMMC, Battery Cables, Harness and Kits. Runs over the whole
          sheet at once.
        </p>

        {/* role -> column mapping */}
        <div className="mt-4">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Which column is which</h3>
          <div className="mt-2 space-y-2.5">
            {ROLES.map((r) => (
              <label key={r.key} className="block">
                <span className="text-sm text-slate-700">
                  {r.label} {r.required && <span className="text-red-500">*</span>}
                </span>
                {r.hint && <span className="block text-[11px] text-slate-400">{r.hint}</span>}
                <select
                  value={fields[r.key]}
                  disabled={!canEdit || !loaded}
                  onChange={(e) => setFields((f) => ({ ...f, [r.key]: e.target.value }))}
                  className={`mt-1 ${selectCls}`}
                >
                  <option value="">— none —</option>
                  {columns.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </div>

        {/* lookup table (drives BOTH fills) */}
        <div className="mt-5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Prefix table
            {(mapCount > 0 || groupCount > 0) && (
              <span className="ml-1 font-normal text-slate-400">
                ({mapCount} prefix → group, {groupCount} group → new prefix)
              </span>
            )}
          </h3>
          <p className="mt-1 text-[11px] text-slate-400">
            Paste your three columns, one row per line:{" "}
            <code className="rounded bg-slate-100 px-1">Braided Wires ⇥ HMBW ⇥ BW</code> (tab, comma or spaces). This one
            table powers both the item-group generation above <em>and</em> filling the New Item Prefix from the group
            (ask the assistant to “fill the new item prefix from the item group”).
          </p>
          <textarea
            value={mapText}
            disabled={!canEdit || !loaded}
            onChange={(e) => {
              setMapText(e.target.value);
              setPreview(null);
              setDone(null);
            }}
            rows={8}
            placeholder={"Item Group\tCurrent Prefix\tNew Prefix\nBraided Wires\tHMBW\tBW\nHarness\t\tHA\nLMR Cable\tLMR400\tLMR"}
            className="mt-2 w-full resize-y rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs leading-relaxed focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-100"
          />
          {canEdit && (
            <button
              onClick={saveTable}
              disabled={saving || !loaded}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : savedOk ? <Check size={14} className="text-emerald-600" /> : <Save size={14} />}
              {savedOk ? "Saved" : "Save table"}
            </button>
          )}
        </div>

        <label className="mt-3 flex items-center gap-2 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={onlyBlank}
            disabled={!canEdit}
            onChange={(e) => setOnlyBlank(e.target.checked)}
            className="rounded border-slate-300"
          />
          Only fill rows where the group is currently blank
        </label>

        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" /> {error}
          </div>
        )}

        {done !== null && (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">
            <Check size={16} className="mt-0.5 shrink-0" /> Updated {done.toLocaleString()} row(s). The grid has refreshed.
          </div>
        )}

        {preview && (
          <div className="mt-3 rounded-lg border border-slate-200">
            <div className="border-b border-slate-200 bg-slate-50 px-3 py-2 text-sm font-medium">
              {preview.count.toLocaleString()} row(s) will change
            </div>
            {preview.sample.length > 0 ? (
              <table className="w-full text-xs">
                <thead className="text-slate-400">
                  <tr>
                    <th className="px-2 py-1 text-left font-medium">Item Code</th>
                    <th className="px-2 py-1 text-left font-medium">From</th>
                    <th className="px-2 py-1 text-left font-medium">→ To</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((s, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="px-2 py-1 font-mono">{s.code || "—"}</td>
                      <td className="px-2 py-1 text-slate-400">{s.from || "(blank)"}</td>
                      <td className="px-2 py-1 font-medium text-indigo-700">{s.to || "(blank)"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="px-3 py-3 text-xs text-slate-500">Nothing would change with the current settings.</p>
            )}
            {preview.count > preview.sample.length && (
              <p className="px-3 py-2 text-[11px] text-slate-400">Showing the first {preview.sample.length}.</p>
            )}
          </div>
        )}
      </div>

      {canEdit && (
        <div className="flex gap-2 border-t border-slate-200 p-3">
          <button
            onClick={() => run(true)}
            disabled={!!busy || !loaded}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            {busy === "preview" ? <Loader2 size={15} className="animate-spin" /> : <Eye size={15} />}
            Preview
          </button>
          <button
            onClick={() => run(false)}
            disabled={!!busy || !loaded || !preview}
            title={!preview ? "Preview first" : "Write the values to every row"}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy === "apply" ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
            Generate
          </button>
        </div>
      )}
      {!canEdit && (
        <div className="border-t border-slate-200 p-3 text-center text-xs text-slate-400">
          Only the owner or an admin can generate the item group.
        </div>
      )}
    </aside>
  );
}
