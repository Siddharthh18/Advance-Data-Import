"use client";

import { useEffect, useMemo, useState } from "react";
import { X, Trash2, Loader2, UserPlus, Clock } from "lucide-react";
import { createClient } from "@/lib/supabase/client";

type Collaborator = { user_id: string; email: string; full_name: string | null; permission: string };
type Invite = { id: string; email: string; permission: string };

const LEVELS = [
  { value: "view", label: "Can view" },
  { value: "edit", label: "Can edit" },
  { value: "admin", label: "Admin" },
];

const emailRe = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export default function ShareDialog({ datasetId, onClose }: { datasetId: string; onClose: () => void }) {
  const supabase = useMemo(() => createClient(), []);
  const [collabs, setCollabs] = useState<Collaborator[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [permission, setPermission] = useState("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [publicAccess, setPublicAccess] = useState<string>(""); // "" | "view" | "edit"

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => setMe(data.user?.id ?? null));
  }, [supabase]);

  async function load() {
    const [{ data: c }, { data: inv }, { data: ds }] = await Promise.all([
      supabase.rpc("get_collaborators", { p_dataset_id: datasetId }),
      supabase.from("dataset_invites").select("id,email,permission").eq("dataset_id", datasetId),
      supabase.from("datasets").select("*").eq("id", datasetId).single(),
    ]);
    setCollabs((c ?? []) as Collaborator[]);
    setInvites((inv ?? []) as Invite[]);
    setPublicAccess(((ds as any)?.public_access as string) ?? "");
  }

  async function changePublic(level: string) {
    setPublicAccess(level); // optimistic
    const { error: e } = await supabase
      .from("datasets")
      .update({ public_access: level === "" ? null : level })
      .eq("id", datasetId);
    if (e) {
      setError("Couldn't change public access: " + e.message);
      load();
    }
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetId]);

  async function addShare() {
    const target = email.trim().toLowerCase();
    setError(null);
    setNotice(null);
    if (!target) return;
    if (!emailRe.test(target)) {
      setError("Enter a valid email address.");
      return;
    }
    if (collabs.some((c) => c.email.toLowerCase() === target)) {
      setError("That person already has access.");
      return;
    }
    if (invites.some((i) => i.email.toLowerCase() === target)) {
      setError("That email is already invited.");
      return;
    }
    setBusy(true);
    try {
      const { data: profile } = await supabase.from("profiles").select("id").ilike("email", target).maybeSingle();
      if (profile) {
        const { error: e } = await supabase
          .from("dataset_shares")
          .insert({ dataset_id: datasetId, shared_with: profile.id, permission });
        if (e) throw e;
        setNotice("Shared — they can open it now.");
      } else {
        const { error: e } = await supabase
          .from("dataset_invites")
          .insert({ dataset_id: datasetId, email: target, permission, invited_by: me });
        if (e) throw e;
        setNotice("Invited — they'll get access the moment they sign in with this email.");
      }
      setEmail("");
      await load();
    } catch (e: any) {
      setError(e?.message || "Couldn't share.");
    } finally {
      setBusy(false);
    }
  }

  async function changePermission(userId: string, perm: string) {
    await supabase.from("dataset_shares").update({ permission: perm }).eq("dataset_id", datasetId).eq("shared_with", userId);
    await load();
  }
  async function removeShare(userId: string) {
    await supabase.from("dataset_shares").delete().eq("dataset_id", datasetId).eq("shared_with", userId);
    await load();
  }
  async function changeInvite(inviteEmail: string, perm: string) {
    await supabase.from("dataset_invites").update({ permission: perm }).eq("dataset_id", datasetId).eq("email", inviteEmail);
    await load();
  }
  async function removeInvite(inviteEmail: string) {
    await supabase.from("dataset_invites").delete().eq("dataset_id", datasetId).eq("email", inviteEmail);
    await load();
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/40 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h2 className="font-semibold">Share this dataset</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X size={18} />
          </button>
        </div>

        <div className="p-5">
          {/* anyone-signed-in access */}
          <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-slate-800">Anyone signed in</p>
              <p className="text-xs text-slate-500">
                {publicAccess === ""
                  ? "Only people you add below can open this."
                  : `Any signed-in user can ${publicAccess === "edit" ? "view and edit" : "view"} it.`}
              </p>
            </div>
            <select
              value={publicAccess}
              onChange={(e) => changePublic(e.target.value)}
              className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
            >
              <option value="">No access</option>
              <option value="view">Can view</option>
              <option value="edit">Can edit</option>
            </select>
          </div>

          <div className="flex gap-2">
            <input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addShare()}
              placeholder="person@email.com"
              className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
            <select
              value={permission}
              onChange={(e) => setPermission(e.target.value)}
              className="rounded-lg border border-slate-300 px-2 py-2 text-sm"
            >
              {LEVELS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
            <button
              onClick={addShare}
              disabled={busy || !email.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy ? <Loader2 size={15} className="animate-spin" /> : <UserPlus size={15} />}
            </button>
          </div>
          {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
          {notice && <p className="mt-2 text-sm text-emerald-700">{notice}</p>}

          <ul className="mt-5 space-y-2">
            {/* people who already have an account */}
            {collabs.map((c) => (
              <li key={c.user_id} className="flex items-center justify-between gap-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-800">{c.full_name || c.email}</p>
                  <p className="truncate text-xs text-slate-400">{c.email}</p>
                </div>
                {c.permission === "owner" ? (
                  <span className="rounded-full bg-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600">Owner</span>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <select
                      value={c.permission}
                      onChange={(e) => changePermission(c.user_id, e.target.value)}
                      className="rounded-lg border border-slate-200 px-2 py-1 text-xs"
                    >
                      {LEVELS.map((l) => (
                        <option key={l.value} value={l.value}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => removeShare(c.user_id)}
                      className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                      title="Remove access"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </li>
            ))}

            {/* pending email invites (no account yet) */}
            {invites.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 rounded-lg border border-amber-100 bg-amber-50/60 px-3 py-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 truncate text-sm font-medium text-slate-800">
                    <Clock size={13} className="shrink-0 text-amber-500" /> {i.email}
                  </p>
                  <p className="truncate text-xs text-amber-600">Invited — pending first sign-in</p>
                </div>
                <div className="flex items-center gap-1.5">
                  <select
                    value={i.permission}
                    onChange={(e) => changeInvite(i.email, e.target.value)}
                    className="rounded-lg border border-slate-200 px-2 py-1 text-xs"
                  >
                    {LEVELS.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() => removeInvite(i.email)}
                    className="rounded p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Cancel invite"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <p className="mt-4 text-xs text-slate-400">
            You can share with anyone by email — they don't need an account yet. When they sign in with Google using
            that email, they automatically get the access you chose. “Can edit” lets them change data; “Admin” can
            also add or remove columns.
          </p>
        </div>
      </div>
    </div>
  );
}
