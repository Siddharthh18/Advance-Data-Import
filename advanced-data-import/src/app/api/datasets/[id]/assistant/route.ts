import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/server-auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { nlToIntent, validateIntent, planSteps, generateTransformSql } from "@/lib/intent";
import type { Column } from "@/lib/types";

// actions that can live inside a batch (the ones apply_operation runs per step)
const BATCHABLE = new Set(["find_replace", "set_value", "clear_value", "delete_rows", "add_column", "delete_column"]);
const warnOf = (raw: any) => (typeof raw?.warning === "string" && raw.warning.trim() ? raw.warning.trim() : undefined);

export const runtime = "nodejs";

// POST { prompt } -> { intent, description, filter }
// The AI turns the sentence into a validated intent. The preview + apply happen
// on the browser via the apply_operation rpc (which runs as the user under RLS).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getRequestUser();
  if (!user) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const admin = createAdminClient();
  // select("*") so a pending migration (ai_rules column) can't 404 the assistant
  const { data: ds } = await admin.from("datasets").select("*").eq("id", id).single();
  if (!ds) return NextResponse.json({ error: "Dataset not found." }, { status: 404 });
  const cols = (ds as any).columns as Column[];
  const rules = ((ds as any).ai_rules as string | null) ?? null;

  const body = await req.json().catch(() => ({}));
  const prompt = String(body.prompt || "");
  if (!prompt) return NextResponse.json({ error: "Ask a question or give an instruction." }, { status: 400 });

  // recent prompt history, oldest first — lets the assistant spot conflicts
  const { data: logRows } = await admin
    .from("dataset_prompt_log")
    .select("prompt")
    .eq("dataset_id", id)
    .order("created_at", { ascending: false })
    .limit(25);
  const history = (logRows ?? []).map((r: any) => r.prompt as string).reverse();

  // The single-shot path: let the model turn the whole request into one intent
  // (it may itself return a batch). Used directly for questions/known jobs, and
  // as the fallback if divide-and-conquer can't produce a clean batch.
  const singleShot = async () => {
    const raw = await nlToIntent(prompt, cols, rules, history);
    const { intent, description } = validateIntent(raw, cols);
    return { intent, description, warning: warnOf(raw) };
  };

  // Only decompose plain multi-change edits. Questions and the big one-shot jobs
  // (item group / new prefix) must stay whole, so we don't pull them apart.
  const bigJobOrQuestion =
    /\b(item group|new item group|new item prefix|new prefix|part number|part no|part #|how many|count|number of|unique|distinct|generate|compute|calculate|derive|populate|sequential|running number|counter|serial)\b/i.test(
      prompt
    );
  const looksMultiPart = /\n|;|\band\b|\bthen\b|\balso\b|\bafter that\b/i.test(prompt) || prompt.length > 140;

  let intent: any, description: string, warning: string | undefined;
  try {
    if (looksMultiPart && !bigJobOrQuestion) {
      // DIVIDE: split into atomic instructions
      const steps = await planSteps(prompt, cols, rules, history);
      if (steps.length > 1) {
        // CONQUER: convert each atomic instruction on its own, in parallel
        const rawSteps = await Promise.all(steps.map((s) => nlToIntent(s, cols, rules, history)));
        // MERGE: one batch (validation resolves columns + ordering dependencies)
        const merged = validateIntent({ action: "batch", steps: rawSteps }, cols);
        const allBatchable =
          merged.intent.action === "batch" && (merged.intent.steps ?? []).every((st) => BATCHABLE.has(st.action));
        if (allBatchable) {
          intent = merged.intent;
          description = merged.description;
          const ws = rawSteps.map(warnOf).filter(Boolean) as string[];
          warning = ws.length ? ws.join(" ") : undefined;
        } else {
          // a step was a question/known job — hand the whole thing to one call
          ({ intent, description, warning } = await singleShot());
        }
      } else {
        ({ intent, description, warning } = await singleShot());
      }
    } else {
      ({ intent, description, warning } = await singleShot());
    }
  } catch {
    // anything went wrong in the divide path — fall back to the single shot
    try {
      ({ intent, description, warning } = await singleShot());
    } catch (e2: any) {
      return NextResponse.json({ error: e2?.message || "I couldn't understand that request." }, { status: 400 });
    }
  }

  // compute: write the read-only transform SQL in a focused second pass
  if (intent?.action === "compute" && !intent.sql) {
    try {
      intent.sql = await generateTransformSql(prompt, cols, intent.target);
    } catch (e: any) {
      return NextResponse.json({ error: e?.message || "I couldn't build that transform." }, { status: 400 });
    }
  }

  // remember this prompt (best-effort) so future requests have the history
  admin.from("dataset_prompt_log").insert({ dataset_id: id, author_id: user.id, prompt }).then(() => {});

  return NextResponse.json({ intent, description, filter: intent.action === "filter", warning });
}
