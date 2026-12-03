"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BookText, X, Loader2, Check, Upload } from "lucide-react";
import { createClient } from "@/lib/supabase/client";

/**
 * Per-dataset AI "rules / knowledge" (developer feature).
 * Whatever is here is handed to the assistant with every command, so it follows
 * your conventions when generating values and interpreting requests, and it can
 * warn when a change goes against a rule. This is CONTEXT the model reads each
 * time — not model training — so edits take effect immediately and cost little.
 * Upload .txt / .docx rule files and their text is appended here.
 */
export default function RulesPanel({
  datasetId,
  onClose,
  canEdit,
}: {
  datasetId: string;
  onClose: () => void;
  canEdit: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [rules, setRules] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    supabase
      .from("datasets")
      .select("*")
      .eq("id", datasetId)
      .single()
      .then(({ data }) => {
        setRules(((data as any)?.ai_rules as string) ?? "");
        setLoaded(true);
      });
  }, [supabase, datasetId]);

  async function onFile(file: File) {
    setExtracting(true);
    try {
      let text = "";
      if (/\.docx$/i.test(file.name)) {
        const mammoth: any = await import("mammoth/mammoth.browser");
        const res = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
        text = res.value || "";
      } else {
        text = await file.text(); // .txt / .md / plain text
      }
      text = text.trim();
      if (!text) {
        alert("Couldn't read any text from that file.");
        return;
      }
      setRules((r) => (r.trim() ? r.trim() + "\n\n" : "") + `# From ${file.name}\n` + text);
      setSaved(false);
    } catch (e: any) {
      alert("Couldn't read that file: " + (e?.message || "unknown error"));
    } finally {
      setExtracting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function save() {
    setSaving(true);
    setSaved(false);
    const { error } = await supabase.rpc("set_ai_rules", { p_dataset_id: datasetId, p_content: rules });
    setSaving(false);
    if (error) alert(error.message);
    else {
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    }
  }

  return (
    <aside className="flex w-[400px] shrink-0 flex-col border-l border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <span className="inline-flex items-center gap-2 font-medium">
          <BookText size={16} className="text-indigo-600" /> AI rules &amp; knowledge
        </span>
        <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-4 py-4">
        <p className="text-sm text-slate-500">
          Rules and facts the assistant follows for this sheet. Sent with every command, so it uses your
          conventions and can flag changes that break a rule. Upload .txt / .docx files or type below.
        </p>

        {canEdit && (
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.docx"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
            />
            <button
              onClick={() => fileRef.current?.click()}
              disabled={extracting}
              className="mt-3 inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              {extracting ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
              {extracting ? "Reading file…" : "Add rules from .txt / .docx"}
            </button>
          </>
        )}

        <div className="mt-3 rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
          <p className="font-medium text-slate-600">Example rules</p>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            <li>If Item Name starts with "GA" and Description contains "Harness", set Prefix to "HA".</li>
            <li>When UOM is blank or "#REF!", the value is "EA".</li>
            <li>Category is always UPPERCASE.</li>
          </ul>
        </div>

        <details className="mt-3 rounded-lg border border-slate-200 p-3 text-xs text-slate-600">
          <summary className="cursor-pointer font-medium text-slate-700">
            How to write rules &amp; prompts that give accurate results
          </summary>
          <div className="mt-2 space-y-3">
            <div>
              <p className="font-medium text-slate-600">Good rules</p>
              <ul className="mt-1 list-disc space-y-1 pl-4">
                <li>One rule per line, each with a clear <em>condition → result</em>.</li>
                <li>Name the exact column and put values in quotes: <em>set "UOM" to "EA" when "UOM" is blank</em>.</li>
                <li>Use concrete words the assistant knows: <em>starts with, contains, is blank, equals</em>.</li>
                <li>For item groups / prefixes, paste the full <em>Item Group · Current Prefix · New Prefix</em> table in the <strong>Item Group</strong> panel — that becomes an exact lookup.</li>
                <li>Avoid vague rules like "clean the data" — there's no condition to act on.</li>
              </ul>
            </div>
            <div>
              <p className="font-medium text-slate-600">Good prompts in the Assistant</p>
              <ul className="mt-1 list-disc space-y-1 pl-4">
                <li>Say the change <em>and</em> the rows: <em>set "Status" to "Fixed" where UOM is "EA"</em>.</li>
                <li>Quote a value for an exact, case-sensitive match: <em>'Harness'</em>. Unquoted ignores case.</li>
                <li>Counting → <em>"how many rows where …"</em>; listing → <em>"unique values of &lt;column&gt;"</em>.</li>
                <li>Big jobs are one phrase: <em>"generate the new item group"</em>, <em>"match the item group and set the new prefix"</em>.</li>
                <li>One instruction at a time is most reliable — you always get a preview before anything changes.</li>
              </ul>
            </div>
          </div>
        </details>

        <textarea
          value={rules}
          disabled={!canEdit || !loaded}
          onChange={(e) => {
            setRules(e.target.value);
            setSaved(false);
          }}
          rows={16}
          placeholder={loaded ? "e.g. If Item Name starts with GA and Description has Harness, Prefix = HA." : "Loading…"}
          className="mt-3 w-full resize-y rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs leading-relaxed focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:bg-slate-100 disabled:text-slate-400"
        />
        {!canEdit && <p className="mt-2 text-xs text-slate-400">Only the owner or an admin can edit these rules.</p>}
      </div>

      {canEdit && (
        <div className="border-t border-slate-200 p-3">
          <button
            onClick={save}
            disabled={saving}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {saving ? (
              <>
                <Loader2 size={15} className="animate-spin" /> Saving…
              </>
            ) : saved ? (
              <>
                <Check size={15} /> Saved
              </>
            ) : (
              "Save rules"
            )}
          </button>
          <p className="mt-2 text-center text-[11px] text-slate-400">
            Press Ctrl/Cmd + Shift + D to hide this developer panel.
          </p>
        </div>
      )}
    </aside>
  );
}
