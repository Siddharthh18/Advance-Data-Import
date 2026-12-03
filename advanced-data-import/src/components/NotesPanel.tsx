"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, X, Send, Loader2, AtSign } from "lucide-react";
import { createClient } from "@/lib/supabase/client";

type Note = {
  id: string;
  body: string;
  author_id: string;
  mentions: string[];
  created_at: string;
};
type Collaborator = { user_id: string; email: string; full_name: string | null; permission: string };

export default function NotesPanel({
  datasetId,
  onClose,
  rowId = null,
  title = "Notes",
  onChanged,
}: {
  datasetId: string;
  onClose: () => void;
  rowId?: string | null; // null = dataset-level notes; set = that row's thread
  title?: string;
  onChanged?: () => void; // called after a note is added (to refresh row counts)
}) {
  const supabase = useMemo(() => createClient(), []);
  const [notes, setNotes] = useState<Note[]>([]);
  const [collabs, setCollabs] = useState<Collaborator[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const authorMap = useMemo(() => {
    const m = new Map<string, string>();
    collabs.forEach((c) => m.set(c.user_id, c.full_name || c.email));
    return m;
  }, [collabs]);

  useEffect(() => {
    (async () => {
      const { data: u } = await supabase.auth.getUser();
      setMe(u.user?.id ?? null);
      const { data: c } = await supabase.rpc("get_collaborators", { p_dataset_id: datasetId });
      setCollabs((c ?? []) as Collaborator[]);
      let q = supabase
        .from("notes")
        .select("id,body,author_id,mentions,created_at")
        .eq("dataset_id", datasetId)
        .order("created_at", { ascending: true });
      q = rowId ? q.eq("row_id", rowId) : q.is("row_id", null);
      const { data: n } = await q;
      setNotes((n ?? []) as Note[]);
      scrollDown();
    })();

    const ch = supabase
      .channel(`notes-${datasetId}-${rowId ?? "ds"}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "notes", filter: `dataset_id=eq.${datasetId}` },
        (payload) => {
          const row = payload.new as any;
          // keep only the notes that belong in this panel (this row, or dataset-level)
          if (rowId ? row.row_id !== rowId : row.row_id) return;
          setNotes((prev) => (prev.some((p) => p.id === row.id) ? prev : [...prev, row as Note]));
          scrollDown();
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetId, rowId]);

  function scrollDown() {
    setTimeout(() => listRef.current?.scrollTo({ top: 1e9, behavior: "smooth" }), 0);
  }

  function mention(c: Collaborator) {
    const token = `@${c.email} `;
    setInput((v) => (v.endsWith(" ") || v === "" ? v + token : v + " " + token));
  }

  async function submit() {
    const body = input.trim();
    if (!body || !me) return;
    setBusy(true);

    const tokens = [...body.matchAll(/@([^\s]+)/g)].map((m) => m[1].toLowerCase());
    const mentions = collabs.filter((c) => tokens.includes(c.email.toLowerCase())).map((c) => c.user_id);

    const { error } = await supabase
      .from("notes")
      .insert({ dataset_id: datasetId, row_id: rowId, body, mentions, author_id: me });
    if (error) alert(error.message);
    else {
      setInput("");
      onChanged?.();
    }
    setBusy(false);
  }

  return (
    <aside className="flex w-[380px] shrink-0 flex-col border-l border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
        <span className="inline-flex items-center gap-2 font-medium">
          <MessageSquare size={16} className="text-indigo-600" /> {title}
        </span>
        <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
          <X size={18} />
        </button>
      </div>

      <div ref={listRef} className="flex-1 min-h-0 space-y-4 overflow-auto px-4 py-4">
        {notes.length === 0 && (
          <p className="text-sm text-slate-500">
            {rowId
              ? "No notes on this row yet. Leave one and @mention a teammate to flag it."
              : "No notes yet. Leave a note for your team and @mention someone to flag it for them."}
          </p>
        )}
        {notes.map((n) => (
          <div key={n.id} className="text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-slate-800">
                {authorMap.get(n.author_id) || "Someone"}
                {n.author_id === me && <span className="ml-1 text-xs text-slate-400">(you)</span>}
              </span>
              <span className="text-xs text-slate-400">{new Date(n.created_at).toLocaleString()}</span>
            </div>
            <p className="mt-0.5 whitespace-pre-line text-slate-700">{renderBody(n.body)}</p>
          </div>
        ))}
      </div>

      <div className="border-t border-slate-200 p-3">
        {collabs.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
              <AtSign size={12} /> mention
            </span>
            {collabs.slice(0, 6).map((c) => (
              <button
                key={c.user_id}
                onClick={() => mention(c)}
                className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-indigo-100 hover:text-indigo-700"
                title={c.email}
              >
                {c.full_name || c.email.split("@")[0]}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={1}
            placeholder="Write a note…"
            className="max-h-32 flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
          />
          <button
            onClick={submit}
            disabled={busy || !input.trim()}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          </button>
        </div>
      </div>
    </aside>
  );
}

// highlight @mentions inside a note body
function renderBody(body: string) {
  return body.split(/(@[^\s]+)/g).map((part, i) =>
    part.startsWith("@") ? (
      <span key={i} className="font-medium text-indigo-600">
        {part}
      </span>
    ) : (
      <span key={i}>{part}</span>
    )
  );
}
