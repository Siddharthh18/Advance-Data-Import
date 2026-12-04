"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, X, Send, Loader2, Check, AlertTriangle, Undo2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import type { Column, FilterCondition } from "@/lib/types";
import { detectFields, detectPartNumberFields, extractInlineTable, type ItemGroupFields } from "@/lib/itemGroup";

type Msg =
  | { role: "user"; text: string }
  | { role: "assistant"; kind: "text"; text: string }
  | { role: "assistant"; kind: "error"; text: string }
  | { role: "assistant"; kind: "confirm"; text: string; intent: any; affected: number; applied?: boolean; warning?: string }
  | { role: "assistant"; kind: "result"; text: string; undoId?: string; undone?: boolean };

// Recognise the two heavy, deterministic jobs from the wording alone, so they
// can run WITHOUT a model round-trip (big speed win). Returns null for anything
// that should still go to the model. Deliberately conservative: it won't fire
// for questions ("how many part numbers"), for clear/delete, or when the prompt
// mixes in another operation.
function fastClassify(p: string): "part_numbers" | "item_group" | null {
  const s = p.toLowerCase();
  const otherOps = /\b(delete|remove|add|replace|rename|clear|set value|how many|count|unique|distinct)\b/.test(s);
  const partish = /\b(part\s*number|part\s*no|part\s*#)\b/.test(s) || /new part number/.test(s);
  const groupish = /\b(new item group|item group)\b/.test(s);
  const genVerb = /\b(generate|create|make|fill|populate|assign|produce|build|recompute|compute|calculate|determine)\b/.test(s);
  if (partish && groupish) return null; // both jobs in one prompt — let the model split it
  if (partish && genVerb && !otherOps) return "part_numbers";
  if (groupish && genVerb && !otherOps) return "item_group";
  return null;
}

export default function AssistantPanel({
  datasetId,
  columns,
  canEdit,
  onClose,
  onApplyFilter,
  onDataChanged,
  onColumnsChanged,
  onBusyChange,
}: {
  datasetId: string;
  columns: Column[];
  canEdit: boolean;
  onClose: () => void;
  onApplyFilter: (c: FilterCondition[]) => void;
  onDataChanged: () => void;
  onColumnsChanged: (c: Column[]) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const storeKey = `dataimport:assist:${datasetId}`;
  // restore the recent conversation so it isn't blank after you close/reopen
  const [messages, setMessages] = useState<Msg[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = localStorage.getItem(`dataimport:assist:${datasetId}`);
      if (raw) return JSON.parse(raw) as Msg[];
    } catch {}
    return [];
  });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // While the assistant is thinking or applying a change, tell the grid so it
  // can go view-only — the user shouldn't hand-edit cells the AI is rewriting.
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  // if the panel ever unmounts mid-run, release the lock so the grid isn't stuck
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  // resizable width (drag the left edge). Persisted per browser.
  const WIDTH_KEY = "dataimport:assistWidth";
  const clampW = (w: number) => Math.min(900, Math.max(320, w));
  const [width, setWidth] = useState<number>(() => {
    if (typeof window === "undefined") return 400;
    const v = Number(localStorage.getItem("dataimport:assistWidth"));
    return v >= 320 && v <= 900 ? v : 400;
  });
  const widthRef = useRef(width);
  const resizing = useRef(false);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizing.current) return;
      const w = clampW(window.innerWidth - e.clientX); // panel sits on the right edge
      widthRef.current = w;
      setWidth(w);
    };
    const onUp = () => {
      if (!resizing.current) return;
      resizing.current = false;
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try {
        localStorage.setItem(WIDTH_KEY, String(widthRef.current));
      } catch {}
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    resizing.current = true;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  };

  // keep the last ~10 exchanges in this browser
  useEffect(() => {
    try {
      localStorage.setItem(storeKey, JSON.stringify(messages.slice(-20)));
    } catch {}
  }, [messages, storeKey]);

  // always show the newest message (also on reopen)
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // grow the input with its content (up to a cap, then it scrolls)
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(el.scrollHeight, 128) + "px";
  }, [input]);

  const firstCol = columns[0];

  function push(m: Msg) {
    setMessages((prev) => [...prev, m]);
    setTimeout(() => listRef.current?.scrollTo({ top: 1e9, behavior: "smooth" }), 0);
  }

  // ---- static, token-free quick questions -----------------------------------
  const suggestions: { label: string; run: () => Promise<void> }[] = [
    {
      label: "How many rows total?",
      run: async () => {
        const { count } = await supabase
          .from("dataset_rows")
          .select("id", { count: "exact", head: true })
          .eq("dataset_id", datasetId);
        push({ role: "assistant", kind: "text", text: `There are ${(count ?? 0).toLocaleString()} rows.` });
      },
    },
    {
      label: "How many rows to review?",
      run: async () => {
        const { count } = await supabase
          .from("dataset_rows")
          .select("id", { count: "exact", head: true })
          .eq("dataset_id", datasetId)
          .eq("status", "to_review");
        push({ role: "assistant", kind: "text", text: `${(count ?? 0).toLocaleString()} rows are marked "To Review".` });
      },
    },
    {
      label: "How many have questions?",
      run: async () => {
        const { count } = await supabase
          .from("dataset_rows")
          .select("id", { count: "exact", head: true })
          .eq("dataset_id", datasetId)
          .eq("status", "has_question");
        push({ role: "assistant", kind: "text", text: `${(count ?? 0).toLocaleString()} rows are marked "Has Question".` });
      },
    },
    ...(firstCol
      ? [
          {
            label: `Blank cells in "${firstCol.label}"`,
            run: async () => {
              const n = await runCount([{ column: firstCol.key, op: "blank" }]);
              push({
                role: "assistant",
                kind: "text",
                text: `${n.toLocaleString()} rows have an empty "${firstCol.label}".`,
              });
            },
          },
          {
            label: `Top values in "${firstCol.label}"`,
            run: async () => {
              const { data } = await supabase
                .from("dataset_rows")
                .select("data")
                .eq("dataset_id", datasetId)
                .limit(2000);
              const freq = new Map<string, number>();
              (data ?? []).forEach((r: any) => {
                const v = (r.data?.[firstCol.key] ?? "").toString();
                if (v) freq.set(v, (freq.get(v) || 0) + 1);
              });
              const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
              const text =
                top.length === 0
                  ? `No values found in "${firstCol.label}".`
                  : `Top values in "${firstCol.label}" (sampled):\n` +
                    top.map(([v, c]) => `• ${v} — ${c}`).join("\n");
              push({ role: "assistant", kind: "text", text });
            },
          },
        ]
      : []),
  ];

  async function runSuggestion(s: { label: string; run: () => Promise<void> }) {
    push({ role: "user", text: s.label });
    setBusy(true);
    try {
      await s.run();
    } catch (e: any) {
      push({ role: "assistant", kind: "error", text: e?.message || "Couldn't run that." });
    } finally {
      setBusy(false);
    }
  }

  // run an exact count with the given conditions — done in the database by the
  // count_rows function so NULL/"" handling is correct and large scans don't
  // silently fail (the old client-side PostgREST filters were flaky on 82k rows).
  async function runCount(where: FilterCondition[]): Promise<number> {
    const { data, error } = await supabase.rpc("count_rows", { p_dataset_id: datasetId, p_where: where });
    if (error) throw new Error(error.message);
    return Number(data ?? 0);
  }

  function countAnswer(n: number, where: FilterCondition[]): string {
    if (where.length === 0) return `There are ${n.toLocaleString()} rows in total.`;
    const parts = where.map((w) => {
      const label = columns.find((c) => c.key === w.column)?.label || w.column;
      if (w.op === "blank") return `${label} is empty`;
      if (w.op === "not_blank") return `${label} is not empty`;
      if (w.op === "contains") return `${label} contains "${w.value}"`;
      if (w.op === "neq") return `${label} is not "${w.value}"`;
      return `${label} = "${w.value}"`;
    });
    return `${n.toLocaleString()} rows where ${parts.join(" and ")}.`;
  }

  // ---- free-form instruction -> preview -------------------------------------
  async function submit() {
    const prompt = input.trim();
    if (!prompt) return;
    setInput("");
    push({ role: "user", text: prompt });
    setBusy(true);
    try {
      // Fast path: obvious deterministic jobs (part numbers / item group) run
      // the built-in generator directly, with NO model call — the big speed win
      // on heavy, repeated commands. Everything else goes to the model.
      const fast = fastClassify(prompt);
      let json: any;
      if (fast) {
        json = { intent: { action: fast } };
      } else {
        const res = await fetch(`/api/datasets/${datasetId}/assistant`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });
        json = await res.json();
        if (!res.ok) throw new Error(json.error || "The assistant couldn't handle that.");
      }

      // "how many …" — count and report the number (no filtering, no change)
      if (json.intent?.action === "count") {
        const where = (json.intent.where ?? []) as FilterCondition[];
        const n = await runCount(where);
        push({ role: "assistant", kind: "text", text: countAnswer(n, where) });
        return;
      }

      // "unique values of X" — list distinct values with counts, in chat
      if (json.intent?.action === "unique") {
        const col = json.intent.column as string;
        const { data, error } = await supabase.rpc("distinct_values", { p_dataset_id: datasetId, p_col: col, p_limit: 300 });
        if (error) {
          push({ role: "assistant", kind: "error", text: error.message });
          return;
        }
        const vals = (data ?? []) as { value: string | null; cnt: number }[];
        const label = columns.find((c) => c.key === col)?.label || col;
        if (vals.length === 0) {
          push({ role: "assistant", kind: "text", text: `No values found in "${label}".` });
          return;
        }
        const lines = vals.map(
          (v) => `• ${v.value === null || v.value === "" ? "(blank)" : v.value} — ${Number(v.cnt).toLocaleString()}`
        );
        push({
          role: "assistant",
          kind: "text",
          text: `${vals.length.toLocaleString()} unique value(s) in "${label}":\n${lines.join("\n")}`,
        });
        return;
      }

      if (json.filter) {
        onApplyFilter((json.intent?.where ?? []) as FilterCondition[]);
        push({ role: "assistant", kind: "result", text: `Filtered the table: ${json.description}` });
        return;
      }
      if (!canEdit) {
        push({ role: "assistant", kind: "error", text: "You have view-only access, so this change can't be applied." });
        return;
      }

      // "New Part Number" — generate the whole column server-side (global
      // counter + revision matching). The detailed rules are built in.
      if (json.intent?.action === "part_numbers") {
        const f = detectPartNumberFields(columns);
        const missing = (["worev", "group", "prefix", "revision", "target"] as const).filter((k) => !f[k]);
        if (missing.length) {
          const labelFor: Record<string, string> = {
            worev: "Item Code (w/o rev)",
            group: "New Item Group",
            prefix: "New Item Prefix",
            revision: "Revision",
            target: "New Part Number",
          };
          push({
            role: "assistant",
            kind: "error",
            text: `I couldn't find these column(s) from the headers: ${missing.map((k) => labelFor[k]).join(", ")}. Make sure they exist in the sheet, then try again.`,
          });
          return;
        }
        const { data: prev, error: pErr } = await supabase.rpc("generate_part_numbers", {
          p_dataset_id: datasetId,
          p_fields: f,
          p_dry_run: true,
        });
        if (pErr) {
          push({ role: "assistant", kind: "error", text: pErr.message });
          return;
        }
        const count = (prev as any)?.count ?? 0;
        push({
          role: "assistant",
          kind: "confirm",
          text: 'Generate the "New Part Number" for every eligible row (global counter, revision suffixes). Only rows with both New Item Group and New Item Prefix are numbered; nothing else is changed.',
          intent: { action: "part_numbers", fields: f },
          affected: count,
          warning: json.warning,
        });
        return;
      }

      // compute: a flexible AI-written transform fills one column
      if (json.intent?.action === "compute") {
        const target = json.intent.target as string;
        const sql = json.intent.sql as string;
        if (!target || !sql) {
          push({ role: "assistant", kind: "error", text: "I couldn't build that computation. Try describing the rule more concretely." });
          return;
        }
        const { data: prev, error: pErr } = await supabase.rpc("compute_transform", {
          p_dataset_id: datasetId,
          p_target: target,
          p_sql: sql,
          p_dry_run: true,
          p_label: "compute",
        });
        if (pErr) {
          push({
            role: "assistant",
            kind: "error",
            text: "That computation couldn't run: " + pErr.message + "\n\nTry rephrasing the rule more concretely, or break it into smaller steps.",
          });
          return;
        }
        const count = (prev as any)?.count ?? 0;
        const tLabel = columns.find((c) => c.key === target)?.label || target;
        const sample = ((prev as any)?.sample ?? []) as { from: string | null; to: string | null }[];
        const preview = sample
          .slice(0, 3)
          .map((s) => `${s.from ? s.from : "(blank)"} → ${s.to ?? ""}`)
          .join(",  ");
        push({
          role: "assistant",
          kind: "confirm",
          text:
            `Compute "${tLabel}" with your rule. ${Number(count).toLocaleString()} row(s) would change; no other column is touched.` +
            (preview ? `\nExamples:  ${preview}` : ""),
          intent: { action: "compute", target, sql },
          affected: count,
          warning: json.warning,
        });
        return;
      }

      // "New Item Group" — the whole formula/cascade runs server-side in ONE
      // pass (no matter how long the request was). We only preview the count.
      if (json.intent?.action === "item_group") {
        const { data: ds } = await supabase
          .from("datasets")
          .select("item_group_fields, prefix_map, ai_rules")
          .eq("id", datasetId)
          .single();
        const saved = ((ds as any)?.item_group_fields ?? {}) as Partial<ItemGroupFields>;
        const det = detectFields(columns);
        const fields: ItemGroupFields = {
          code: saved.code || det.code,
          name: saved.name || det.name,
          description: saved.description || det.description,
          type_main: saved.type_main || det.type_main,
          type_sub: saved.type_sub || det.type_sub,
          category: saved.category || det.category,
          target: saved.target || det.target,
          prefix: saved.prefix || det.prefix,
        };
        // source the lookup from the prompt, the AI rules, or the saved panel
        // table (prompt wins, then rules, then saved)
        const inline = extractInlineTable(prompt);
        const fromRules = extractInlineTable(((ds as any)?.ai_rules as string) ?? "");
        const map = {
          ...((ds as any)?.prefix_map ?? {}),
          ...fromRules.prefixMap,
          ...inline.prefixMap,
        } as Record<string, string>;

        if (!fields.code || !fields.target) {
          push({
            role: "assistant",
            kind: "error",
            text: "I couldn't tell which column is the Item Code or the New Item Group from the headers. Rename them to clearer names, or tell me which columns to use in your message, then ask again.",
          });
          return;
        }

        const { data: prev, error: pErr } = await supabase.rpc("generate_item_group", {
          p_dataset_id: datasetId,
          p_fields: fields,
          p_map: map,
          p_only_blank: false,
          p_dry_run: true,
        });
        if (pErr) {
          push({ role: "assistant", kind: "error", text: pErr.message });
          return;
        }
        const count = (prev as any)?.count ?? 0;
        const notes: string[] = [];
        if (Object.keys(map).length === 0)
          notes.push('No prefix list found, so only the built-in rules (LMR400, HMOE, HMMC, Battery Cables, Harness, Kits) ran. Put your "Current Prefix → Item Group" table in AI rules or in the message for the rest.');
        if (!fields.type_main)
          notes.push('I couldn’t find your "Type (RM/FG/TL…)" column from the headers — most rows will stay blank without it.');
        push({
          role: "assistant",
          kind: "confirm",
          text: json.description + (notes.length ? "\n\n" + notes.map((n) => "• " + n).join("\n") : ""),
          intent: { action: "item_group", fields, map, only_blank: false },
          affected: count,
          warning: json.warning,
        });
        return;
      }

      // "New Item Prefix from New Item Group" (saved column→column lookup).
      if (json.intent?.action === "map_column") {
        const { data: ds } = await supabase
          .from("datasets")
          .select("item_group_fields, group_prefix_map, ai_rules")
          .eq("id", datasetId)
          .single();
        const saved = ((ds as any)?.item_group_fields ?? {}) as Partial<ItemGroupFields>;
        const det = detectFields(columns);
        const groupCol = json.intent.source || saved.target || det.target; // read: New Item Group
        const prefixCol = json.intent.target || saved.prefix || det.prefix; // write: New Item Prefix

        // Build the lookup, most trustworthy first:
        //   1) pairs the model read from the table (handles any spacing)
        //   2) table parsed from the prompt
        //   3) table parsed from the AI rules
        //   4) (last) the legacy saved map
        const modelPairs =
          json.intent.pairs && typeof json.intent.pairs === "object" ? (json.intent.pairs as Record<string, string>) : {};
        const inline = extractInlineTable(prompt);
        const fromRules = extractInlineTable(((ds as any)?.ai_rules as string) ?? "");
        let map: Record<string, string> =
          Object.keys(modelPairs).length
            ? modelPairs
            : Object.keys(inline.groupPrefixMap).length
            ? inline.groupPrefixMap
            : Object.keys(fromRules.groupPrefixMap).length
            ? fromRules.groupPrefixMap
            : ((ds as any)?.group_prefix_map ?? {});
        // reject an identity map (group -> same group): that's the bug where the
        // group name ends up in the prefix column instead of its code
        const hasRealMapping = Object.entries(map).some(
          ([k, v]) => String(v).trim().toLowerCase() !== String(k).trim().toLowerCase()
        );
        if (!hasRealMapping) map = {};

        if (!groupCol || !prefixCol) {
          push({
            role: "assistant",
            kind: "error",
            text: "I couldn't tell which columns are the New Item Group and New Item Prefix from the headers. Make sure those columns exist (or name them in your message), then ask again.",
          });
          return;
        }
        if (groupCol === prefixCol) {
          push({
            role: "assistant",
            kind: "error",
            text: "The source and target look like the same column. Tell me which column to read (e.g. New Item Group) and which to fill (New Item Prefix).",
          });
          return;
        }
        if (Object.keys(map).length === 0) {
          push({
            role: "assistant",
            kind: "error",
            text: "I couldn't read a valid Item Group → New Prefix table (each row needs the group name and a DIFFERENT short code, e.g. “Braided Wires → BRW”). Paste it in the message or put it in AI rules, then try again.",
          });
          return;
        }

        const { data: prev, error: pErr } = await supabase.rpc("apply_value_map", {
          p_dataset_id: datasetId,
          p_source: groupCol,
          p_target: prefixCol,
          p_map: map,
          p_only_blank: false,
          p_dry_run: true,
        });
        if (pErr) {
          push({ role: "assistant", kind: "error", text: pErr.message });
          return;
        }
        const count = (prev as any)?.count ?? 0;
        const sLabel = columns.find((c) => c.key === groupCol)?.label || groupCol;
        const tLabel = columns.find((c) => c.key === prefixCol)?.label || prefixCol;
        push({
          role: "assistant",
          kind: "confirm",
          text: `Fill "${tLabel}" from "${sLabel}" using your saved prefix table.`,
          intent: { action: "map_column", source: groupCol, target: prefixCol, map, only_blank: false },
          affected: count,
          warning: json.warning,
        });
        return;
      }

      // multi-step: show the ordered steps; they run in sequence on apply
      if (json.intent?.action === "batch") {
        push({
          role: "assistant",
          kind: "confirm",
          text: json.description,
          intent: json.intent,
          affected: 0,
          warning: json.warning,
        });
        return;
      }

      // Preview the change against the database — runs as you, under RLS.
      const { data: preview, error: pErr } = await supabase.rpc("apply_operation", {
        p_dataset_id: datasetId,
        p_intent: json.intent,
        p_dry_run: true,
      });
      if (pErr) {
        push({ role: "assistant", kind: "error", text: pErr.message });
        return;
      }
      push({
        role: "assistant",
        kind: "confirm",
        text: json.description,
        intent: json.intent,
        affected: (preview as any)?.affected ?? 0,
        warning: json.warning,
      });
    } catch (e: any) {
      push({ role: "assistant", kind: "error", text: e?.message || "Something went wrong." });
    } finally {
      setBusy(false);
    }
  }

  // snapshot what a change will touch so it can be undone, then return the undo id
  async function takeSnapshot(intent: any): Promise<string | undefined> {
    // compute makes its own undo snapshot inside compute_transform
    if (intent.action === "compute") return undefined;
    try {
      const a = intent.action;
      let columns: string[] = [];
      let saveColumns = false;
      let deleteWhere: any = null;
      let rowsWhere: any = null; // snapshot ONLY the rows a change actually touches
      if (a === "set_value" || a === "clear_value") {
        columns = [intent.column];
        rowsWhere = intent.where && intent.where.length ? intent.where : null;
      } else if (a === "find_replace") {
        columns = [intent.column];
        rowsWhere = intent.find ? [{ column: intent.column, op: "contains", value: intent.find }] : null;
      } else if (a === "map_column") {
        columns = intent.target ? [intent.target] : [];
        rowsWhere = intent.map ? [{ column: intent.source, op: "in", values: Object.keys(intent.map) }] : null;
      } else if (a === "item_group") {
        columns = intent.fields?.target ? [intent.fields.target] : []; // whole column (any row can change)
      } else if (a === "part_numbers") {
        columns = intent.fields?.target ? [intent.fields.target] : [];
        // only the rows with both group and prefix get numbered
        if (intent.fields?.group && intent.fields?.prefix)
          rowsWhere = [
            { column: intent.fields.group, op: "not_blank" },
            { column: intent.fields.prefix, op: "not_blank" },
          ];
      } else if (a === "add_column" || a === "delete_column") {
        saveColumns = true;
      } else if (a === "delete_rows") {
        deleteWhere = intent.where ?? [];
      } else if (a === "batch") {
        saveColumns = true;
        const set = new Set<string>();
        for (const st of intent.steps ?? []) if (st.column) set.add(st.column);
        columns = [...set];
      }
      const { data } = await supabase.rpc("undo_snapshot", {
        p_dataset_id: datasetId,
        p_label: a,
        p_columns: columns,
        p_save_columns: saveColumns,
        p_delete_where: deleteWhere,
        p_rows_where: rowsWhere,
      });
      return (data as string) || undefined;
    } catch {
      return undefined; // snapshot is best-effort; undo just won't be offered
    }
  }

  async function undo(idx: number, undoId: string) {
    setBusy(true);
    try {
      const { error } = await supabase.rpc("undo_apply", { p_undo_id: undoId });
      if (error) throw new Error(error.message);
      setMessages((prev) => prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "result" ? { ...m, undone: true } : m)));
      push({ role: "assistant", kind: "text", text: "Undone — the change was reversed." });
      onDataChanged();
    } catch (e: any) {
      push({ role: "assistant", kind: "error", text: e?.message || "Couldn't undo that." });
    } finally {
      setBusy(false);
    }
  }

  async function apply(idx: number, intent: any) {
    setBusy(true);
    try {
      // capture a restore point BEFORE the change runs
      const undoId = await takeSnapshot(intent);

      // compute: run the AI-written transform (it makes its own undo snapshot)
      if (intent.action === "compute") {
        const { data: result, error } = await supabase.rpc("compute_transform", {
          p_dataset_id: datasetId,
          p_target: intent.target,
          p_sql: intent.sql,
          p_dry_run: false,
          p_label: "compute",
        });
        if (error) throw new Error(error.message);
        setMessages((prev) =>
          prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m))
        );
        const n = (result as any)?.count ?? 0;
        push({ role: "assistant", kind: "result", text: `Done — computed ${Number(n).toLocaleString()} row(s).`, undoId: (result as any)?.undo_id || undefined });
        onDataChanged();
        return;
      }

      // "New Part Number": one server-side pass
      if (intent.action === "part_numbers") {
        const { data: result, error } = await supabase.rpc("generate_part_numbers", {
          p_dataset_id: datasetId,
          p_fields: intent.fields,
          p_dry_run: false,
        });
        if (error) throw new Error(error.message);
        setMessages((prev) =>
          prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m))
        );
        const n = (result as any)?.count ?? 0;
        push({ role: "assistant", kind: "result", text: `Done — set the New Part Number on ${Number(n).toLocaleString()} row(s).`, undoId });
        onDataChanged();
        return;
      }

      // "New Item Group": one server-side pass over the whole dataset
      if (intent.action === "item_group") {
        const { data: result, error } = await supabase.rpc("generate_item_group", {
          p_dataset_id: datasetId,
          p_fields: intent.fields,
          p_map: intent.map,
          p_only_blank: !!intent.only_blank,
          p_dry_run: false,
        });
        if (error) throw new Error(error.message);
        setMessages((prev) =>
          prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m))
        );
        const n = (result as any)?.count ?? 0;
        push({ role: "assistant", kind: "result", text: `Done — set the New Item Group on ${Number(n).toLocaleString()} row(s).`, undoId });
        onDataChanged();
        return;
      }

      // column→column lookup: one server-side pass
      if (intent.action === "map_column") {
        const { data: result, error } = await supabase.rpc("apply_value_map", {
          p_dataset_id: datasetId,
          p_source: intent.source,
          p_target: intent.target,
          p_map: intent.map,
          p_only_blank: !!intent.only_blank,
          p_dry_run: false,
        });
        if (error) throw new Error(error.message);
        setMessages((prev) =>
          prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m))
        );
        const n = (result as any)?.count ?? 0;
        push({ role: "assistant", kind: "result", text: `Done — set the prefix on ${Number(n).toLocaleString()} row(s).`, undoId });
        onDataChanged();
        return;
      }

      // multi-step: run each step in order; a column added early is usable later
      if (intent.action === "batch") {
        const steps = (intent.steps ?? []) as any[];
        let touchedColumns = false;
        for (let s = 0; s < steps.length; s++) {
          const step = steps[s];
          if (step.action === "filter") {
            onApplyFilter((step.where ?? []) as FilterCondition[]);
            continue;
          }
          const { data, error } = await supabase.rpc("apply_operation", {
            p_dataset_id: datasetId,
            p_intent: step,
            p_dry_run: false,
          });
          if (error) throw new Error(`Step ${s + 1} failed: ${error.message}`);
          if (step.action === "add_column" || step.action === "delete_column") touchedColumns = true;
        }
        setMessages((prev) => prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m)));
        push({ role: "assistant", kind: "result", text: `Done — ran ${steps.length} step(s).`, undoId });
        if (touchedColumns) {
          const { data } = await supabase.from("datasets").select("columns").eq("id", datasetId).single();
          if (data?.columns) onColumnsChanged(data.columns as Column[]);
        }
        onDataChanged();
        return;
      }

      const { data: result, error } = await supabase.rpc("apply_operation", {
        p_dataset_id: datasetId,
        p_intent: intent,
        p_dry_run: false,
      });
      if (error) throw new Error(error.message);

      setMessages((prev) => prev.map((m, i) => (i === idx && m.role === "assistant" && m.kind === "confirm" ? { ...m, applied: true } : m)));
      const n = (result as any)?.affected ?? 0;
      push({ role: "assistant", kind: "result", text: `Done — ${Number(n).toLocaleString()} row(s) updated.`, undoId });

      if (intent.action === "add_column" || intent.action === "delete_column") {
        const { data } = await supabase.from("datasets").select("columns").eq("id", datasetId).single();
        if (data?.columns) onColumnsChanged(data.columns as Column[]);
      }
      onDataChanged();
    } catch (e: any) {
      push({ role: "assistant", kind: "error", text: e?.message || "Couldn't apply the change." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="relative flex shrink-0 flex-col border-l border-slate-200 bg-white" style={{ width }}>
      {/* drag handle to resize */}
      <div
        onMouseDown={startResize}
        title="Drag to resize"
        className="absolute left-0 top-0 z-30 h-full w-1.5 -translate-x-1/2 cursor-col-resize bg-transparent transition-colors hover:bg-indigo-300/60"
      />
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <span className="inline-flex items-center gap-2 font-medium">
          <Sparkles size={16} className="text-indigo-600" /> Assistant
        </span>
        <div className="flex items-center gap-2">
          {messages.length > 0 && (
            <button
              onClick={() => {
                setMessages([]);
                try {
                  localStorage.removeItem(storeKey);
                } catch {}
              }}
              className="text-xs text-slate-400 hover:text-slate-600"
              title="Clear this conversation"
            >
              Clear
            </button>
          )}
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X size={18} />
          </button>
        </div>
      </div>

      <div ref={listRef} className="flex-1 min-h-0 space-y-3 overflow-auto px-4 py-4">
        {messages.length === 0 && (
          <div>
            <p className="text-sm text-slate-500">
              Ask about your data, or tell me what to change — find &amp; replace, set or clear values, add/remove
              columns, delete rows, or filter the view.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <button
                  key={s.label}
                  onClick={() => runSuggestion(s)}
                  disabled={busy}
                  className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 disabled:opacity-50"
                >
                  {s.label}
                </button>
              ))}
            </div>

            <details className="mt-4 rounded-lg border border-slate-200 p-3 text-xs text-slate-600">
              <summary className="cursor-pointer font-medium text-slate-700">Tips for accurate results</summary>
              <ul className="mt-2 list-disc space-y-1 pl-4">
                <li>Say the change <em>and</em> which rows: <em>set "Status" to "Fixed" where UOM is "EA"</em>.</li>
                <li>Quote a value for an exact, case-sensitive match — <em>'Harness'</em>. Unquoted ignores case.</li>
                <li>Counting → <em>"how many rows where …"</em>; a list → <em>"unique values of &lt;column&gt;"</em>.</li>
                <li>Big jobs are one phrase: <em>"generate the new item group"</em>, <em>"match the item group and set the new prefix"</em>.</li>
                <li>One instruction at a time is most reliable — you always get a preview first.</li>
              </ul>
            </details>
          </div>
        )}

        {messages.map((m, i) => {
          if (m.role === "user") {
            return (
              <div key={i} className="ml-auto max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-indigo-600 px-3 py-2 text-sm text-white">
                {m.text}
              </div>
            );
          }
          if (m.kind === "error") {
            return (
              <div key={i} className="flex max-w-[90%] items-start gap-2 rounded-2xl rounded-bl-sm bg-red-50 px-3 py-2 text-sm text-red-700">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" /> {m.text}
              </div>
            );
          }
          if (m.kind === "confirm") {
            const isBatch = m.intent?.action === "batch";
            return (
              <div key={i} className="max-w-[90%] rounded-2xl rounded-bl-sm border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm">
                {isBatch ? (
                  <>
                    <p className="font-medium text-slate-700">
                      This runs {m.intent?.steps?.length ?? 0} steps, in order:
                    </p>
                    <p className="mt-1 whitespace-pre-line text-slate-600">{m.text}</p>
                  </>
                ) : (
                  <p className="text-slate-700">{m.text}</p>
                )}
                {m.warning && (
                  <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800">
                    <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                    <span>
                      <span className="font-semibold">Heads up — this goes against a rule or something you did before: </span>
                      {m.warning} You can still apply it, or cancel to adjust.
                    </span>
                  </div>
                )}
                {!isBatch && (
                  <p className="mt-1 text-xs text-slate-500">
                    {m.intent?.action === "add_column" || m.intent?.action === "delete_column" ? (
                      "This changes the table's columns."
                    ) : (
                      <>
                        This will affect <span className="font-semibold tabular">{m.affected.toLocaleString()}</span> row(s).
                      </>
                    )}
                  </p>
                )}
                {!isBatch &&
                  m.affected === 0 &&
                  m.intent?.action !== "add_column" &&
                  m.intent?.action !== "delete_column" && (
                    <p className="mt-1 rounded-md bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800">
                      No rows match, so nothing would change. Likely the value or column is slightly off — matching
                      ignores case, so check the spelling/column, or try "unique values of &lt;column&gt;" to see the
                      exact values present.
                    </p>
                  )}
                {m.applied ? (
                  <p className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                    <Check size={13} /> Applied
                  </p>
                ) : (
                  <div className="mt-2 flex gap-2">
                    <button
                      onClick={() => apply(i, m.intent)}
                      disabled={busy}
                      className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                    >
                      Apply change
                    </button>
                    <button
                      onClick={() =>
                        setMessages((prev) => prev.map((mm, j) => (j === i && mm.role === "assistant" && mm.kind === "confirm" ? { ...mm, applied: true } : mm)))
                      }
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-600 hover:bg-white"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            );
          }
          // text / result
          return (
            <div key={i} className="max-w-[90%] whitespace-pre-line rounded-2xl rounded-bl-sm bg-slate-100 px-3 py-2 text-sm text-slate-700">
              {m.text}
              {m.kind === "result" && m.undoId && (
                <div className="mt-1.5">
                  {m.undone ? (
                    <span className="text-xs text-slate-400">Undone</span>
                  ) : (
                    <button
                      onClick={() => undo(i, m.undoId!)}
                      disabled={busy}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                      title="Reverse this change"
                    >
                      <Undo2 size={12} /> Undo
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {busy && (
          <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-sm bg-slate-100 px-3 py-2 text-sm text-slate-500">
            <Loader2 size={14} className="animate-spin" /> Working…
          </div>
        )}
      </div>

      <div className="border-t border-slate-200 p-3">
        <div className="flex items-end gap-2">
          <textarea
            ref={taRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!busy) submit();
              }
            }}
            disabled={busy}
            rows={1}
            placeholder={busy ? "Working…" : 'e.g. replace "N/A" with blank in Email'}
            className="max-h-32 flex-1 resize-none overflow-y-auto rounded-lg border border-slate-300 px-3 py-2 text-sm leading-5 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400"
          />
          <button
            onClick={submit}
            disabled={busy || !input.trim()}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          </button>
        </div>
        <p className="mt-1.5 text-[11px] text-slate-400">Changes always preview first — nothing is applied until you confirm.</p>
      </div>
    </aside>
  );
}
