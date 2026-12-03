"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Table2, LogOut } from "lucide-react";

export default function TopBar({ email }: { email: string }) {
  const router = useRouter();

  async function signOut() {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  return (
    <header className="shrink-0 sticky top-0 z-20 border-b border-slate-200 bg-white/90 backdrop-blur">
      <div className="w-full px-4 h-14 flex items-center justify-between">
        <Link href="/" className="flex items-center gap-2">
          <span className="grid place-items-center w-8 h-8 rounded-lg bg-indigo-600 text-white">
            <Table2 size={16} />
          </span>
          <span className="font-semibold tracking-tight">Data Import</span>
        </Link>
        <div className="flex items-center gap-3">
          <span className="text-sm text-slate-500 hidden sm:inline">{email}</span>
          <button
            onClick={signOut}
            className="inline-flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900"
          >
            <LogOut size={15} /> Sign out
          </button>
        </div>
      </div>
    </header>
  );
}
