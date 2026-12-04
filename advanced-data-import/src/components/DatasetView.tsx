"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Sparkles,
  MessageSquare,
  Share2,
  Filter,
  X,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Download,
  BookText,
  Pencil,
  Check,
  Trash2,
  AlertTriangle,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  STATUS_OPTIONS,
  type Column,
  type DatasetRow,
  type FilterCondition,
  type Permission,
  type RowStatus,
} from "@/lib/types";
import AssistantPanel from "./AssistantPanel";
import NotesPanel from "./NotesPanel";
import RulesPanel from "./RulesPanel";
import ShareDialog from "./ShareDialog";

const PAGE_SIZES = [25, 50, 100, 250];

const STATUS_STYLE: Record<string, string> = {
  to_review: "bg-amber-100 text-amber-800",
  has_question: "bg-sky-100 text-sky-800",
  fixed: "bg-emerald-100 text-emerald-800",
  "": "bg-slate-100 text-slate-500",
};

export default function DatasetView({
  datasetId,
  name,
  columns: initialColumns,
  permission,
  initialRowCount,
}: {
  datasetId: string;
  name: string;
  columns: Column[];
  permission: Permission;
  initialRowCount: number;
}) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const canEdit = ["owner", "admin", "edit"].includes(permission);
  const canShare = permission === "owner";
  const canDelete = permission === "owner"; // only the importer/owner can delete

  const [delOpen, setDelOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  async function deleteDataset() {
    setDeleting(true);
    // Deleting a dataset cascades to tens of thousands of rows, which blows past
    // the default 8s statement timeout from the browser client. Do it in a
    // SECURITY DEFINER function that raises the timeout and checks ownership.
    const { error } = await supabase.rpc("delete_dataset", { p_dataset_id: datasetId });
    if (error) {
      setDeleting(false);
      alert("Couldn't delete: " + error.message);
      return;
    }
    router.push("/");
    router.refresh();
  }

  // inline rename of the sheet (owner/admin)
  const [sheetName, setSheetName] = useState(name);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(name);
  const [savingName, setSavingName] = useState(false);
  async function saveName() {
    const next = nameDraft.trim();
    if (!next || next === sheetName) {
      setEditingName(false);
      setNameDraft(sheetName);
      return;
    }
    setSavingName(true);
    const { error } = await supabase.from("datasets").update({ name: next }).eq("id", datasetId);
    setSavingName(false);
    if (error) {
      alert("Couldn't rename: " + error.message);
      return;
    }
    setSheetName(next);
    setEditingName(false);
    router.refresh();
  }

  const [columns, setColumns] = useState<Column[]>(initialColumns);
  const [rows, setRows] = useState<DatasetRow[]>([]);
  const [total, setTotal] = useState(initialRowCount);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [filterInputs, setFilterInputs] = useState<Record<string, string>>({});
  const [extraConditions, setExtraConditions] = useState<FilterCondition[]>([]);
  const [conditions, setConditions] = useState<FilterCondition[]>([]);

  const [panel, setPanel] = useState<null | "assistant" | "notes" | "rules" | "itemgroup">(null);
  const [shareOpen, setShareOpen] = useState(false);
  // once the assistant has been opened we keep it mounted (just hidden) so work
  // in progress isn't thrown away — and its result still lands — if you close it
  const [assistantMounted, setAssistantMounted] = useState(false);
  // true while the assistant is thinking / applying — the grid goes view-only
  const [assistantBusy, setAssistantBusy] = useState(false);

  // row-level notes
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [noteCounts, setNoteCounts] = useState<Record<string, number>>({});
  const [notesNonce, setNotesNonce] = useState(0);

  const openPanel = useCallback((p: "assistant" | "notes" | "rules" | "itemgroup") => {
    setActiveRowId(null);
    if (p === "assistant") setAssistantMounted(true);
    setPanel((cur) => (cur === p ? null : p));
  }, []);
  const openRowNotes = useCallback((rowId: string) => {
    setPanel(null);
    setActiveRowId(rowId);
  }, []);

  // hidden developer mode (reveals the Rules / knowledge upload). Toggle with
  // Ctrl/Cmd + Shift + D. Remembered per browser.
  const canManageRules = ["owner", "admin"].includes(permission);
  const [devMode, setDevMode] = useState(false);
  useEffect(() => {
    try {
      setDevMode(localStorage.getItem("dataimport:dev") === "1");
    } catch {}
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "D" || e.key === "d")) {
        e.preventDefault();
        setDevMode((v) => {
          const next = !v;
          try {
            localStorage.setItem("dataimport:dev", next ? "1" : "0");
          } catch {}
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqSeq = useRef(0);
  const [nonce, setNonce] = useState(0);
  const [showSearching, setShowSearching] = useState(false);

  // per-column pixel widths (drag the header edge to resize)
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const dragState = useRef<{ key: string; startX: number; startW: number } | null>(null);
  const widthsLoaded = useRef(false);

  // paging without re-counting: remember which filter the total was counted for
  const countedSig = useRef<string | null>(null);

  // column reordering (drag a header). Saved to the dataset, so owner-only.
  const canReorder = permission === "owner";
  const dragColRef = useRef<string | null>(null);
  const suppressDrag = useRef(false);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  // ---- translate filter inputs -> conditions (debounced) --------------------
  useEffect(() => {
    if (filterTimer.current) clearTimeout(filterTimer.current);
    filterTimer.current = setTimeout(() => {
      const fromInputs: FilterCondition[] = Object.entries(filterInputs)
        .filter(([, v]) => v.trim() !== "")
        .map(([column, value]) => ({ column, op: "contains", value }));
      setConditions([...fromInputs, ...extraConditions]);
      setPage(1);
    }, 300);
    return () => {
      if (filterTimer.current) clearTimeout(filterTimer.current);
    };
  }, [filterInputs, extraConditions]);

  // ---- fetch the current page -----------------------------------------------
  // Each call gets a sequence number; only the newest response is allowed to
  // update state, so overlapping fetches (fast typing, or a refresh right after
  // an edit) never let a stale response win — and none get cancelled, so a
  // legitimate refresh always completes.
  const fetchRows = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);

    const from = (page - 1) * pageSize;
    const sig = JSON.stringify(conditions);
    const needCount = countedSig.current !== sig;

    try {
      // 1) ROWS — fetched SERVER-SIDE via page_rows, which applies the SAME
      //    filter logic and the same long statement_timeout as count_rows. The
      //    old path read the page straight from PostgREST; on a cold 82k-row
      //    scan a "contains" filter could exceed PostgREST's short timeout,
      //    come back as an error, and leave the PREVIOUS (unfiltered) rows on
      //    screen while the count still updated — the "1 rows" header over a
      //    full grid that only fixed itself on the second (warm) try. Going
      //    through page_rows makes the rows and the count agree every time.
      const { data, error } = await supabase.rpc("page_rows", {
        p_dataset_id: datasetId,
        p_where: conditions,
        p_offset: from,
        p_limit: pageSize,
      });
      if (seq !== reqSeq.current) return; // a newer fetch started — drop this result
      if (error) {
        // never keep stale rows that contradict the filter/count — clear and
        // let the grid show a retry prompt instead of lying about what's shown.
        setRows([]);
        setFetchError(error.message || "Couldn't load rows.");
      } else {
        setRows((data ?? []) as DatasetRow[]);
        setFetchError(null);
      }
      setLoading(false);
    } catch (e: any) {
      if (seq === reqSeq.current) {
        setRows([]);
        setFetchError(e?.message || "Couldn't load rows.");
        setLoading(false);
      }
      return;
    }

    // 2) COUNT — only when the filter changed. Done in the database (count_rows)
    //    for correct NULL/"" handling. It shares its WHERE logic with page_rows,
    //    so the number and the rows can never disagree. Tolerant of failure: on
    //    error we keep the previous total.
    if (needCount) {
      try {
        const { data: cnt, error: cErr } = await supabase.rpc("count_rows", {
          p_dataset_id: datasetId,
          p_where: conditions,
        });
        if (seq === reqSeq.current && !cErr && cnt != null) {
          setTotal(Number(cnt));
          countedSig.current = sig;
        }
      } catch {
        /* keep the previous total; the rows already rendered */
      }
    }
  }, [supabase, datasetId, conditions, page, pageSize]);

  useEffect(() => {
    fetchRows();
  }, [fetchRows, nonce]);

  // Show the blocking "Searching…" overlay only if a query takes a moment, so
  // fast searches don't flicker but slow ones clearly read as in-progress.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    if (loading) t = setTimeout(() => setShowSearching(true), 150);
    else setShowSearching(false);
    return () => {
      if (t) clearTimeout(t);
    };
  }, [loading]);

  // ---- column widths: load saved ones once, default new columns to 180px ----
  useEffect(() => {
    setColWidths((cw) => {
      let base = cw;
      if (!widthsLoaded.current) {
        widthsLoaded.current = true;
        try {
          const raw = localStorage.getItem(`dsview:${datasetId}:widths`);
          if (raw) base = { ...JSON.parse(raw) };
        } catch {}
      }
      const next = { ...base };
      let changed = base !== cw;
      for (const c of columns) {
        if (next[c.key] == null) {
          next[c.key] = 180;
          changed = true;
        }
      }
      return changed ? next : cw;
    });
  }, [columns, datasetId]);

  // persist widths so they stick across reloads (per browser)
  useEffect(() => {
    if (!widthsLoaded.current) return;
    try {
      localStorage.setItem(`dsview:${datasetId}:widths`, JSON.stringify(colWidths));
    } catch {}
  }, [datasetId, colWidths]);

  // ---- drag-to-resize a column ----------------------------------------------
  const onResizeMove = useCallback((e: MouseEvent) => {
    const st = dragState.current;
    if (!st) return;
    const w = Math.max(60, st.startW + (e.clientX - st.startX));
    setColWidths((cw) => ({ ...cw, [st.key]: w }));
  }, []);
  const onResizeUp = useCallback(() => {
    dragState.current = null;
    suppressDrag.current = false;
    document.removeEventListener("mousemove", onResizeMove);
    document.removeEventListener("mouseup", onResizeUp);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  }, [onResizeMove]);
  const startResize = useCallback(
    (e: React.MouseEvent, key: string) => {
      e.preventDefault();
      e.stopPropagation();
      suppressDrag.current = true; // don't let a resize start a column drag
      dragState.current = { key, startX: e.clientX, startW: colWidths[key] ?? 180 };
      document.addEventListener("mousemove", onResizeMove);
      document.addEventListener("mouseup", onResizeUp);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    },
    [colWidths, onResizeMove, onResizeUp]
  );

  // ---- reorder columns by dragging a header (owner/admin; saved to the set) --
  const reorderColumn = useCallback(
    (fromKey: string, toKey: string) => {
      if (fromKey === toKey) return;
      const fromIdx = columns.findIndex((c) => c.key === fromKey);
      const toIdx = columns.findIndex((c) => c.key === toKey);
      if (fromIdx < 0 || toIdx < 0) return;
      const next = [...columns];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      setColumns(next); // optimistic
      supabase
        .from("datasets")
        .update({ columns: next })
        .eq("id", datasetId)
        .then(({ error }) => {
          if (error) alert("Couldn't save the new column order: " + error.message);
        });
    },
    [columns, supabase, datasetId]
  );

  const onHeaderDragStart = useCallback((e: React.DragEvent, key: string) => {
    if (suppressDrag.current) {
      e.preventDefault();
      return;
    }
    dragColRef.current = key;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", key); // required for drag to start in some browsers
  }, []);
  const onHeaderDragOver = useCallback((e: React.DragEvent) => {
    if (dragColRef.current) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    }
  }, []);
  const onHeaderDragEnter = useCallback((key: string) => {
    if (dragColRef.current && dragColRef.current !== key) setDragOverKey(key);
  }, []);
  const onHeaderDrop = useCallback(
    (e: React.DragEvent, key: string) => {
      e.preventDefault();
      const from = dragColRef.current;
      dragColRef.current = null;
      setDragOverKey(null);
      if (from) reorderColumn(from, key);
    },
    [reorderColumn]
  );
  const onHeaderDragEnd = useCallback(() => {
    dragColRef.current = null;
    setDragOverKey(null);
  }, []);

  // ---- realtime: refetch when anyone edits (debounced so a big bulk update's
  //      flood of events collapses into a single refresh) ----------------------
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      countedSig.current = null; // row count may have changed — recount next fetch
      setNonce((n) => n + 1);
    }, 800);
  }, []);

  useEffect(() => {
    const ch = supabase
      .channel(`rows-${datasetId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "dataset_rows", filter: `dataset_id=eq.${datasetId}` },
        scheduleRefresh
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, datasetId, scheduleRefresh]);

  // ---- row note counts for the visible page ---------------------------------
  useEffect(() => {
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) {
      setNoteCounts({});
      return;
    }
    let cancelled = false;
    supabase
      .from("notes")
      .select("row_id")
      .eq("dataset_id", datasetId)
      .in("row_id", ids)
      .then(({ data }) => {
        if (cancelled) return;
        const counts: Record<string, number> = {};
        (data ?? []).forEach((n: any) => {
          if (n.row_id) counts[n.row_id] = (counts[n.row_id] || 0) + 1;
        });
        setNoteCounts(counts);
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, datasetId, rows, notesNonce]);

  // live-update the note counts when anyone adds/removes a note
  useEffect(() => {
    const ch = supabase
      .channel(`notes-count-${datasetId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notes", filter: `dataset_id=eq.${datasetId}` },
        () => setNotesNonce((n) => n + 1)
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, datasetId]);

  // ---- mutations ------------------------------------------------------------
  const saveCell = useCallback(
    async (rowId: string, col: string, value: string) => {
      // optimistic
      setRows((rs) => rs.map((r) => (r.id === rowId ? { ...r, data: { ...r.data, [col]: value } } : r)));
      const { error } = await supabase.rpc("update_cell", { p_row_id: rowId, p_col: col, p_value: value });
      if (error) {
        alert(error.message);
        fetchRows();
      }
    },
    [supabase, fetchRows]
  );

  const saveStatus = useCallback(
    async (rowId: string, status: RowStatus) => {
      setRows((rs) => rs.map((r) => (r.id === rowId ? { ...r, status } : r)));
      const { error } = await supabase.rpc("set_status", { p_row_id: rowId, p_status: status });
      if (error) {
        alert(error.message);
        fetchRows();
      }
    },
    [supabase, fetchRows]
  );

  // ---- assistant callbacks --------------------------------------------------
  const applyAssistantFilter = useCallback((conds: FilterCondition[]) => {
    const inputs: Record<string, string> = {};
    const extra: FilterCondition[] = [];
    for (const c of conds) {
      if (c.op === "contains") inputs[c.column] = c.value ?? "";
      else extra.push(c);
    }
    setFilterInputs(inputs);
    setExtraConditions(extra);
  }, []);

  const clearFilters = useCallback(() => {
    setFilterInputs({});
    setExtraConditions([]);
  }, []);

  const onColumnsChanged = useCallback((cols: Column[]) => setColumns(cols), []);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const filtersActive = conditions.length > 0;

  // fixed-layout widths: row-number + status + each data column
  const ROWNUM_W = 56;
  const NOTES_W = 52;
  const STATUS_W = 150;
  const totalWidth = ROWNUM_W + NOTES_W + STATUS_W + columns.reduce((s, c) => s + (colWidths[c.key] ?? 180), 0);

  return (
    <div className="flex-1 flex min-h-0">
      {/* main column */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* toolbar */}
        <div className="shrink-0 flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-3">
          <div className="min-w-0">
            {editingName ? (
              <div className="flex items-center gap-1.5">
                <input
                  autoFocus
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveName();
                    if (e.key === "Escape") {
                      setEditingName(false);
                      setNameDraft(sheetName);
                    }
                  }}
                  disabled={savingName}
                  maxLength={200}
                  className="w-72 max-w-full rounded-md border border-indigo-300 px-2 py-1 text-lg font-semibold tracking-tight focus:outline-none focus:ring-2 focus:ring-indigo-100 disabled:opacity-60"
                />
                <button onClick={saveName} disabled={savingName} className="rounded-md p-1.5 text-emerald-600 hover:bg-emerald-50" title="Save name">
                  {savingName ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                </button>
                <button
                  onClick={() => {
                    setEditingName(false);
                    setNameDraft(sheetName);
                  }}
                  disabled={savingName}
                  className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100"
                  title="Cancel"
                >
                  <X size={16} />
                </button>
              </div>
            ) : (
              <div className="group flex min-w-0 items-center gap-1.5">
                <h1 className="truncate text-lg font-semibold tracking-tight">{sheetName}</h1>
                {canManageRules && (
                  <button
                    onClick={() => {
                      setNameDraft(sheetName);
                      setEditingName(true);
                    }}
                    className="shrink-0 rounded-md p-1 text-slate-400 opacity-0 transition hover:bg-slate-100 hover:text-slate-700 group-hover:opacity-100"
                    title="Rename this sheet"
                  >
                    <Pencil size={14} />
                  </button>
                )}
              </div>
            )}
            <p className="text-xs text-slate-500 tabular">
              {total.toLocaleString()} rows · {columns.length} columns ·{" "}
              <span className="capitalize">{permission}</span> access
            </p>
          </div>
          <div className="flex items-center gap-2">
            {filtersActive && (
              <button
                onClick={clearFilters}
                disabled={showSearching}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                <X size={14} /> Clear filters
              </button>
            )}
            <PanelButton active={panel === "assistant"} onClick={() => openPanel("assistant")} icon={<Sparkles size={15} />} label="Assistant" />
            <PanelButton active={panel === "notes"} onClick={() => openPanel("notes")} icon={<MessageSquare size={15} />} label="Notes" />
            {devMode && canManageRules && (
              <PanelButton active={panel === "rules"} onClick={() => openPanel("rules")} icon={<BookText size={15} />} label="AI rules" />
            )}
            <a
              href={`/api/datasets/${datasetId}/export`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
              title="Download all rows as CSV (opens in Excel)"
            >
              <Download size={15} /> Download
            </a>
            {canShare && (
              <button
                onClick={() => setShareOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700"
              >
                <Share2 size={15} /> Share
              </button>
            )}
            {canDelete && (
              <button
                onClick={() => setDelOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-sm text-slate-600 hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                title="Delete this sheet"
              >
                <Trash2 size={15} /> Delete
              </button>
            )}
          </div>
        </div>

        {/* grid + pagination wrapper (relative, so the search overlay covers both) */}
        <div className="relative flex-1 flex flex-col min-h-0">
          {/* view-only banner while the assistant is applying a change */}
          {assistantBusy && (
            <div className="shrink-0 flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs font-medium text-amber-800">
              <Loader2 size={13} className="animate-spin" />
              Assistant is working — the sheet is view-only until it finishes.
            </div>
          )}
          {/* grid */}
          <div className="grid-scroll flex-1 min-h-0 overflow-auto">
          <table
            className="border-separate border-spacing-0 text-sm"
            style={{ tableLayout: "fixed", width: totalWidth, minWidth: "100%" }}
          >
            <colgroup>
              <col style={{ width: ROWNUM_W }} />
              <col style={{ width: STATUS_W }} />
              <col style={{ width: NOTES_W }} />
              {columns.map((c) => (
                <col key={c.key} style={{ width: colWidths[c.key] ?? 180 }} />
              ))}
            </colgroup>
            <thead className="sticky top-0 z-10">
              <tr>
                <Th className="text-right">#</Th>
                <Th>Status</Th>
                <Th className="text-center">
                  <MessageSquare size={14} className="inline text-slate-400" aria-label="Row notes" />
                </Th>
                {columns.map((c) => (
                  <ResizableTh
                    key={c.key}
                    label={c.label}
                    draggable={canReorder}
                    isDropTarget={dragOverKey === c.key}
                    onResizeStart={(e) => startResize(e, c.key)}
                    onDragStart={(e) => onHeaderDragStart(e, c.key)}
                    onDragOver={onHeaderDragOver}
                    onDragEnter={() => onHeaderDragEnter(c.key)}
                    onDrop={(e) => onHeaderDrop(e, c.key)}
                    onDragEnd={onHeaderDragEnd}
                  />
                ))}
              </tr>
              <tr>
                <FilterTh />
                <FilterTh>
                  {filtersActive ? (
                    <button
                      onClick={clearFilters}
                      disabled={showSearching}
                      className="inline-flex items-center gap-1 rounded border border-indigo-200 bg-white px-2 py-1 text-xs font-medium text-indigo-600 hover:bg-indigo-50 disabled:opacity-50"
                      title="Clear all column filters"
                    >
                      <X size={12} /> Clear
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                      <Filter size={12} /> filter →
                    </span>
                  )}
                </FilterTh>
                <FilterTh />
                {columns.map((c) => (
                  <FilterTh key={c.key}>
                    <input
                      value={filterInputs[c.key] ?? ""}
                      onChange={(e) => setFilterInputs((f) => ({ ...f, [c.key]: e.target.value }))}
                      disabled={showSearching}
                      placeholder="contains…"
                      className="w-full rounded border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-400 focus:outline-none disabled:cursor-not-allowed disabled:bg-slate-100"
                    />
                  </FilterTh>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-indigo-50/30">
                  <Td className="text-right text-slate-400 tabular">{r.row_index + 1}</Td>
                  <Td>
                    <select
                      value={r.status ?? ""}
                      onChange={(e) => saveStatus(r.id, (e.target.value || null) as RowStatus)}
                      disabled={assistantBusy}
                      className={`w-full rounded px-1.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-60 ${STATUS_STYLE[r.status ?? ""]}`}
                    >
                      {STATUS_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </Td>
                  <Td className="p-0 text-center">
                    <button
                      onClick={() => openRowNotes(r.id)}
                      className={`relative inline-flex h-6 w-6 items-center justify-center rounded hover:bg-indigo-100 ${
                        activeRowId === r.id ? "bg-indigo-100 text-indigo-700" : "text-slate-400"
                      }`}
                      title="Open notes for this row"
                    >
                      <MessageSquare size={14} />
                      {noteCounts[r.id] > 0 && (
                        <span className="absolute -right-1 -top-1 grid h-3.5 min-w-[14px] place-items-center rounded-full bg-indigo-600 px-0.5 text-[9px] font-semibold leading-none text-white">
                          {noteCounts[r.id]}
                        </span>
                      )}
                    </button>
                  </Td>
                  {columns.map((c) => (
                    <EditableCell
                      key={c.key}
                      value={r.data[c.key] ?? ""}
                      editable={canEdit && !assistantBusy}
                      onCommit={(v) => saveCell(r.id, c.key, v)}
                    />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>

            {!loading && rows.length === 0 && (
              <div className="grid place-items-center py-20 text-sm text-slate-400">
                {fetchError ? (
                  <div className="flex flex-col items-center gap-2 text-center">
                    <span className="text-slate-500">Couldn&apos;t load these rows just now.</span>
                    <button
                      onClick={() => {
                        setFetchError(null);
                        fetchRows();
                      }}
                      className="rounded-md border border-indigo-200 bg-white px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-50"
                    >
                      Retry
                    </button>
                  </div>
                ) : (
                  "No rows match your filters."
                )}
              </div>
            )}
          </div>

        {/* pagination */}
        <div className="shrink-0 flex items-center justify-between gap-3 border-t border-slate-200 bg-white px-4 py-2.5 text-sm">
          <div className="flex items-center gap-2 text-slate-500">
            <span>Rows per page</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(1);
              }}
              className="rounded border border-slate-200 px-2 py-1"
            >
              {PAGE_SIZES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-3">
            <span className="tabular text-slate-500">
              Page {page} of {totalPages.toLocaleString()}
            </span>
            <div className="flex items-center gap-1">
              <button
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="rounded border border-slate-200 p-1.5 disabled:opacity-40 hover:bg-slate-50"
              >
                <ChevronLeft size={16} />
              </button>
              <input
                type="number"
                value={page}
                min={1}
                max={totalPages}
                onChange={(e) => {
                  const p = Math.min(totalPages, Math.max(1, Number(e.target.value) || 1));
                  setPage(p);
                }}
                className="w-16 rounded border border-slate-200 px-2 py-1 text-center tabular"
              />
              <button
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="rounded border border-slate-200 p-1.5 disabled:opacity-40 hover:bg-slate-50"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        </div>

          {/* blocking "Searching…" overlay — keeps you from touching stale rows mid-query */}
          {showSearching && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-white/60 backdrop-blur-[2px]">
              <div className="flex items-center gap-2.5 rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm">
                <Loader2 className="animate-spin text-indigo-600" size={16} /> Searching…
              </div>
            </div>
          )}
        </div>
      </div>

      {/* right panel — a specific row's notes takes priority over the toolbar panels */}
      {activeRowId ? (
        <NotesPanel
          key={activeRowId}
          datasetId={datasetId}
          rowId={activeRowId}
          title={`Row ${(rows.find((r) => r.id === activeRowId)?.row_index ?? 0) + 1} notes`}
          onChanged={() => setNotesNonce((n) => n + 1)}
          onClose={() => setActiveRowId(null)}
        />
      ) : panel === "notes" ? (
        <NotesPanel datasetId={datasetId} onClose={() => setPanel(null)} />
      ) : panel === "rules" ? (
        <RulesPanel datasetId={datasetId} canEdit={["owner", "admin"].includes(permission)} onClose={() => setPanel(null)} />
      ) : null}

      {/* Assistant stays mounted after first open (hidden when not active) so a
          long job keeps running and its result still arrives if you close it. */}
      {assistantMounted && (
        <div className={!activeRowId && panel === "assistant" ? "contents" : "hidden"}>
          <AssistantPanel
            datasetId={datasetId}
            columns={columns}
            canEdit={canEdit}
            onClose={() => setPanel(null)}
            onApplyFilter={applyAssistantFilter}
            onDataChanged={() => {
              countedSig.current = null; // force a recount (rows may have been added/deleted)
              fetchRows();
            }}
            onColumnsChanged={onColumnsChanged}
            onBusyChange={setAssistantBusy}
          />
        </div>
      )}

      {shareOpen && <ShareDialog datasetId={datasetId} onClose={() => setShareOpen(false)} />}

      {delOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h2 className="font-semibold">Delete sheet</h2>
              <button onClick={() => !deleting && setDelOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X size={18} />
              </button>
            </div>
            <div className="p-5">
              <div className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-3">
                <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
                <p className="text-sm text-red-700">
                  This permanently deletes <span className="font-semibold">{sheetName}</span> and all of its{" "}
                  {total.toLocaleString()} rows, plus its notes, shares, and rules. This cannot be undone.
                </p>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  onClick={() => setDelOpen(false)}
                  disabled={deleting}
                  className="rounded-lg border border-slate-200 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  onClick={deleteDataset}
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
    </div>
  );
}

/* ---- small presentational helpers --------------------------------------- */

function ResizableTh({
  label,
  draggable,
  isDropTarget,
  onResizeStart,
  onDragStart,
  onDragOver,
  onDragEnter,
  onDrop,
  onDragEnd,
}: {
  label: string;
  draggable: boolean;
  isDropTarget: boolean;
  onResizeStart: (e: React.MouseEvent) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragEnter: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}) {
  return (
    <th
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnter={onDragEnter}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      title={draggable ? `${label} — drag to move, drag the right edge to resize` : label}
      className={`relative select-none border-b border-slate-200 bg-slate-100 px-3 py-2 text-left font-medium text-slate-600 ${
        draggable ? "cursor-grab active:cursor-grabbing" : ""
      } ${isDropTarget ? "bg-indigo-100 ring-2 ring-inset ring-indigo-400" : ""}`}
    >
      <span className="pointer-events-none block truncate pr-1">{label}</span>
      <span
        onMouseDown={onResizeStart}
        className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-indigo-400/60 active:bg-indigo-500"
        title="Drag to resize"
      />
    </th>
  );
}

function Th({ children, className = "" }: { children?: React.ReactNode; className?: string }) {
  return (
    <th className={`whitespace-nowrap border-b border-slate-200 bg-slate-100 px-3 py-2 text-left font-medium text-slate-600 ${className}`}>
      {children}
    </th>
  );
}
function FilterTh({ children, className = "" }: { children?: React.ReactNode; className?: string }) {
  return <th className={`border-b border-slate-200 bg-slate-50 px-2 py-1.5 ${className}`}>{children}</th>;
}
function Td({ children, className = "" }: { children?: React.ReactNode; className?: string }) {
  return <td className={`border-b border-slate-100 px-3 py-1.5 ${className}`}>{children}</td>;
}

function PanelButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm ${
        active ? "border-indigo-300 bg-indigo-50 text-indigo-700" : "border-slate-200 text-slate-600 hover:bg-slate-50"
      }`}
    >
      {icon} {label}
    </button>
  );
}

/* ---- editable cell (memoised so typing in one cell doesn't rerender all) -- */

const EditableCell = memo(function EditableCell({
  value,
  editable,
  onCommit,
}: {
  value: string;
  editable: boolean;
  onCommit: (v: string) => void;
}) {
  const [local, setLocal] = useState(value);
  useEffect(() => setLocal(value), [value]);

  if (!editable) {
    return <td className="truncate border-b border-slate-100 px-3 py-1.5 text-slate-700" title={value}>{value}</td>;
  }

  return (
    <td className="border-b border-slate-100 p-0">
      <input
        value={local}
        onChange={(e) => setLocal(e.target.value)}
        onBlur={() => local !== value && onCommit(local)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setLocal(value);
        }}
        className="w-full min-w-[120px] bg-transparent px-3 py-1.5 text-slate-700 focus:bg-white focus:outline-none focus:ring-2 focus:ring-inset focus:ring-indigo-300"
      />
    </td>
  );
});
