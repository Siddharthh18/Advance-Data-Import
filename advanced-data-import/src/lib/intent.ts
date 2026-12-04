import Anthropic from "@anthropic-ai/sdk";
import type { Column } from "./types";

/**
 * Design note
 * -----------
 * The AI's ONLY job is to turn a sentence into a tiny, strict JSON "intent".
 * It never writes SQL. We validate every field (column names, ops) and then the
 * database function `apply_operation` turns the intent into parameterised SQL.
 * This keeps tokens tiny, accuracy high, and makes SQL injection impossible.
 */

export const ACTIONS = [
  "batch", // run several operations in order (e.g. add a column AND set its values)
  "count", // answer "how many …" with a number (no data change, no filter)
  "unique", // list the distinct values of one column (shown in chat, no filter)
  "filter", // just change the on-screen view (no data change)
  "find_replace",
  "set_value",
  "clear_value",
  "delete_rows",
  "add_column",
  "delete_column",
  "item_group", // run the whole "New Item Group" formula/cascade server-side
  "map_column", // set one column from another via a saved lookup table (e.g. New Item Prefix from Item Group)
  "part_numbers", // generate the "New Part Number" column (global counter + revision matching)
  "compute", // flexible: an AI-written read-only SQL transform fills one column (counters, cross-row, derived values)
] as const;
export type Action = (typeof ACTIONS)[number];

export type WhereCond = { column: string; op: string; value?: string; cs?: boolean };

export type Intent = {
  action: Action;
  column?: string;
  find?: string;
  replace?: string;
  value?: string;
  match?: "exact" | "contains";
  label?: string;
  after?: string; // add_column: put the new column directly to the right of this one
  before?: string; // add_column: put it directly to the left of this one
  where?: WhereCond[];
  steps?: Intent[]; // batch: the ordered list of operations
  source?: string; // map_column: the column whose value is looked up
  target?: string; // map_column: the column to write the mapped value into
  pairs?: Record<string, string>; // map_column: the lookup the model read from the table/rules
  sql?: string; // compute: the AI-written read-only SELECT that computes the target column
};

const WHERE_OPS = ["eq", "neq", "contains", "starts_with", "ends_with", "blank", "not_blank"];

function resolveColumn(name: string | undefined, cols: Column[]): string | undefined {
  if (!name) return undefined;
  const n = name.trim().toLowerCase();
  const byKey = cols.find((c) => c.key.toLowerCase() === n);
  if (byKey) return byKey.key;
  const byLabel = cols.find((c) => c.label.toLowerCase() === n);
  if (byLabel) return byLabel.key;
  const slug = n.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const bySlug = cols.find((c) => c.key === slug);
  return bySlug?.key;
}

function labelOf(key: string | undefined, cols: Column[]): string {
  return cols.find((c) => c.key === key)?.label || key || "";
}

function describe(i: Intent, cols: Column[]): string {
  const col = labelOf(i.column, cols);
  const whereTxt =
    i.where && i.where.length
      ? " where " +
        i.where
          .map((w) => {
            const l = labelOf(w.column, cols);
            if (w.op === "blank") return `${l} is empty`;
            if (w.op === "not_blank") return `${l} is not empty`;
            if (w.op === "contains") return `${l} contains "${w.value}"`;
            if (w.op === "starts_with") return `${l} starts with "${w.value}"`;
            if (w.op === "ends_with") return `${l} ends with "${w.value}"`;
            if (w.op === "neq") return `${l} is not "${w.value}"`;
            return `${l} = "${w.value}"`;
          })
          .join(" and ")
      : "";
  switch (i.action) {
    case "batch":
      return `${i.steps?.length ?? 0} steps`;
    case "count":
      return `Count rows${whereTxt || " (all rows)"}`;
    case "unique":
      return `List the unique values in "${col}"`;
    case "filter":
      return `Show only rows${whereTxt || " (no condition)"}`;
    case "find_replace":
      return `In "${col}", replace ${i.match === "exact" ? "cells equal to" : "text"} "${i.find}" with "${i.replace}"${whereTxt}`;
    case "set_value":
      return `Set "${col}" to "${i.value}"${whereTxt || " for every row"}`;
    case "clear_value":
      return `Clear "${col}"${whereTxt || " for every row"}`;
    case "delete_rows":
      return `Delete rows${whereTxt || " (all rows)"}`;
    case "add_column": {
      const pos = i.after
        ? ` to the right of "${labelOf(i.after, cols)}"`
        : i.before
        ? ` to the left of "${labelOf(i.before, cols)}"`
        : "";
      return `Add a new column "${i.label}"${pos}`;
    }
    case "delete_column":
      return `Delete the column "${col}"`;
    case "item_group":
      return `Generate the "New Item Group" for every row from your item-group rules`;
    case "map_column": {
      const s = labelOf(i.source, cols);
      const t = labelOf(i.target, cols);
      if (s && t) return `Fill "${t}" from "${s}" using your saved lookup table`;
      return `Fill the New Item Prefix from the New Item Group using your saved lookup table`;
    }
    case "part_numbers":
      return `Generate the "New Part Number" for every eligible row (global counter + revision matching)`;
    case "compute": {
      const t = labelOf(i.target, cols);
      return t ? `Compute "${t}" for every row with a custom rule` : `Compute a column with a custom rule`;
    }
  }
}

function slugify(label: string, taken: Set<string>): string {
  let k = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "column";
  let f = k;
  let i = 2;
  while (taken.has(f)) f = `${k}_${i++}`;
  taken.add(f);
  return f;
}

// Validate + normalise the raw JSON the model returned. Throws friendly errors.
export function validateIntent(raw: any, cols: Column[]): { intent: Intent; description: string } {
  if (!raw || typeof raw !== "object") throw new Error("I couldn't understand that request. Try rephrasing it.");
  const action = String(raw.action || "").trim() as Action;
  if (!ACTIONS.includes(action)) throw new Error(`I can't do "${raw.action || "that"}" yet.`);

  // batch: validate each step in order, making columns added by earlier steps
  // available to later ones (so "add column X then set X" validates).
  if (action === "batch") {
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    if (rawSteps.length === 0) throw new Error("I split that into steps but couldn't read them. Try one change at a time.");
    let runningCols = [...cols];
    const steps: Intent[] = [];
    const descs: string[] = [];
    for (const rs of rawSteps) {
      const { intent: si, description: sd } = validateIntent(rs, runningCols);
      steps.push(si);
      descs.push(sd);
      if (si.action === "add_column" && si.label) {
        const taken = new Set(runningCols.map((c) => c.key));
        const key = slugify(si.label, taken);
        runningCols = [...runningCols, { key, label: si.label, type: "text" }];
      }
    }
    return { intent: { action: "batch", steps }, description: descs.map((d, i) => `${i + 1}. ${d}`).join("\n") };
  }

  const intent: Intent = { action };

  // map_column: look up one column's value in a saved table and write another.
  // Columns are optional — the client defaults to New Item Group -> New Item Prefix.
  if (action === "map_column") {
    const source = resolveColumn(raw.source, cols);
    const target = resolveColumn(raw.target, cols);
    if (source) intent.source = source;
    if (target) intent.target = target;
    // the model reads the user's "group -> code" table into pairs; keep only
    // string->string entries, and drop identity rows (a value equal to its key
    // means the table wasn't really read — never write the group back as the code)
    if (raw.pairs && typeof raw.pairs === "object" && !Array.isArray(raw.pairs)) {
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.pairs)) {
        const key = String(k).trim();
        const val = v == null ? "" : String(v).trim();
        if (key && val && key.toLowerCase() !== val.toLowerCase()) clean[key] = val;
      }
      if (Object.keys(clean).length) intent.pairs = clean;
    }
    return { intent, description: describe(intent, cols) };
  }

  // compute: a flexible AI-written transform fills one column. The SQL itself is
  // generated in a second focused pass (generateTransformSql) and attached later.
  if (action === "compute") {
    const target = resolveColumn(raw.target || raw.column, cols);
    if (!target)
      throw new Error(
        `I couldn't tell which column to compute. Name the column to fill (columns are: ${cols.map((c) => c.label).join(", ")}).`
      );
    intent.target = target;
    if (typeof raw.sql === "string" && raw.sql.trim()) intent.sql = raw.sql;
    return { intent, description: describe(intent, cols) };
  }

  if (["find_replace", "set_value", "clear_value", "delete_column", "unique"].includes(action)) {
    const col = resolveColumn(raw.column, cols);
    if (!col)
      throw new Error(
        `I couldn't find a column called "${raw.column ?? ""}". Columns are: ${cols.map((c) => c.label).join(", ")}.`
      );
    intent.column = col;
  }

  if (action === "find_replace") {
    intent.find = String(raw.find ?? "");
    intent.replace = String(raw.replace ?? "");
    intent.match = raw.match === "exact" ? "exact" : "contains";
  }
  if (action === "set_value") intent.value = String(raw.value ?? "");
  if (action === "add_column") {
    intent.label = String(raw.label || raw.column || "New Column");
    if (raw.value != null) intent.value = String(raw.value);
    const after = resolveColumn(raw.after, cols);
    const before = resolveColumn(raw.before, cols);
    if (after) intent.after = after;
    else if (before) intent.before = before;
  }

  if (Array.isArray(raw.where)) {
    intent.where = raw.where.map((w: any) => {
      const c = resolveColumn(w.column, cols);
      if (!c) throw new Error(`A condition refers to an unknown column "${w.column ?? ""}".`);
      const op = WHERE_OPS.includes(w.op) ? w.op : "contains";
      return { column: c, op, value: w.value != null ? String(w.value) : undefined, cs: w.cs === true };
    });
  }

  return { intent, description: describe(intent, cols) };
}

function systemPrompt(cols: Column[], rules?: string | null, history?: string[]): string {
  const colList = cols.map((c) => `- "${c.label}" (key: ${c.key})`).join("\n");
  // Rules may be typed or pulled from an uploaded .txt/.docx, and written in
  // plain human language. Pass them through (capped so a huge document can't blow
  // the context) and tell the model to interpret their MEANING, not just keywords.
  const rulesText = rules && rules.trim() ? rules.trim().slice(0, 12000) : "";
  const rulesBlock = rulesText
    ? `\nThe dataset owner has provided RULES / knowledge below (typed, or uploaded from a .txt/.docx). They may be in everyday human language — read them for MEANING and apply them when choosing values or interpreting the request, even if the wording is loose (e.g. "items whose Name starts with GA and Description has Harness should get prefix HA"). If the rules describe building the New Item Group, prefer the "item_group" action; if they describe setting the New Item Prefix from the item group, prefer "map_column". RULES:\n"""\n${rulesText}\n"""\n`
    : "";
  const historyBlock =
    history && history.length
      ? `\nRecent instructions the user has already run on this dataset (oldest first). Use them ONLY to notice if the new request contradicts one of them:\n${history.map((h) => `- ${h}`).join("\n")}\n`
      : "";
  return `You convert a user's request about a data table into ONE JSON object. Output ONLY the JSON — no prose, no markdown fences.

UNDERSTANDING THE REQUEST (read for intent, not keywords):
- The user writes in everyday, imperfect language — typos, loose grammar, different words for the same thing. Map meaning to actions. Treat as the same: set / make / put / change / update / assign a value; remove / clear / empty a value; delete / remove rows; add / create / insert a column; find / replace / swap text; show / filter / see rows; how many / count / number of; unique / distinct / list the values of.
- Match columns LOOSELY to the list below: ignore case, extra spaces, and small spelling slips, and accept a close or partial name (e.g. "item grp", "the group column" → "New Item Group"). Always output the column's exact label from the list.
- DIVIDE AND CONQUER: if the request bundles SEVERAL changes, output a "batch" whose steps are each exactly ONE change, in order. If a later step uses a column an earlier step adds, put the add_column step first.
- Never invent a column or value the user didn't give. If you genuinely can't tell which column is meant, choose the closest one from the list rather than failing.

The table has these columns:
${colList}
${rulesBlock}${historyBlock}

Allowed "action" values and their fields:
- "batch": do SEVERAL operations in order. Use this whenever the request needs more than one step (e.g. "add a column AND set its values", or applying several mappings at once). Field: steps[] — an array of the other action objects, in the order they should run. IMPORTANT: if a later step uses a column an earlier step creates, put the add_column step first.
- "count": report HOW MANY rows match. Use this whenever the user asks "how many", "count", "number of", etc. Fields: where[] (empty = all rows)
- "unique": LIST the distinct values of one column (returned as a list in chat, NOT a filter). Use this whenever the user asks for "unique values", "distinct values", "the list of values", "what values are in X", etc. Field: column
- "filter": show a subset on screen. Fields: where[]
- "find_replace": fields: column, find, replace, match ("contains" default or "exact"), optional where[]
- "set_value": fields: column, value, optional where[]
- "clear_value": fields: column, optional where[]   (empties the cell)
- "delete_rows": fields: where[]   (required — refuse to delete everything unless where is clearly "all")
- "add_column": fields: label, optional after (put the new column to the RIGHT of this column) OR before (to the LEFT of this column)
- "delete_column": fields: column
- "item_group": compute / fill the "New Item Group" column for EVERY row from its item-group rules — the Item Code prefix, Type, Category, the "FG Prefix" lookup, and the built-in special cases (LMR400, HMOE/DIODE, HMMC, Battery Cables, Harness, Kits, TL→tools, non-FG→blank). Use this for ANY request to determine / generate / calculate / fill / recompute the "New Item Group" (or just "item group"), HOWEVER long and detailed the description. It needs NO other fields. NEVER express this as a batch of set_value steps.
- "map_column": fill one column from another column's value using a lookup table. Fields: source (column to read — usually "New Item Group"), target (column to write — usually "New Item Prefix"), and "pairs" — the lookup as a JSON object { "<group/source value>": "<code/new value>", ... }. Use this for ANY request to set / fill / match / update the "New Item Prefix" from the "New Item Group" (or "match the item group and set the new prefix", "change the prefix as per the table/rules", "apply the new prefix mapping"). READ the two-column table the user gives — in this message OR in the RULES above — and copy it EXACTLY into "pairs" (left value → right code). The left side is the group name (keep its spaces), the right side is the short code. NEVER map a group to itself. If no table is anywhere, omit "pairs". NEVER express this as a batch of set_value steps.
- "part_numbers": generate the "New Part Number" column for the whole sheet (a global running counter, a base number per item, and revision suffixes linked to the Revision-0 base row). Use this for ANY request to generate / create / make / fill part numbers (however long and detailed the rules the user pastes). It needs NO other fields — the rules are built in. NEVER express this as set_value or a batch.
- "compute": the FLEXIBLE catch-all. Use it when the request fills/derives ONE column with logic the other actions CANNOT express — a running/sequential number or counter, an ID built from other columns, a value looked up from OTHER rows (cross-row), a calculation, a conditional formula, text built/parsed/formatted from other columns, numbering within groups, etc. Fields: just target (the column to fill). Do NOT write SQL — only identify that it's a compute task and which column to fill. Prefer the specific actions (set_value, map_column, item_group, part_numbers) when they fit; use "compute" only when none of them can do it.

"where" is an array of conditions combined with AND. Each: {column, op, value, cs}.
op is one of: eq, neq, contains, starts_with, ends_with, blank, not_blank. (blank/not_blank need no value.)

CASE: matching IGNORES case by default — omit "cs" (or set it false). Set "cs": true on a condition ONLY when the user clearly asks for an exact/literal match: they put the value in quotes (e.g. 'Harness' or "EA"), or say "exactly", "case sensitive", "match case", "capital", "uppercase/lowercase". Otherwise never set cs.

CONFLICT CHECK: if the requested change CONTRADICTS one of the RULES above, or contradicts a recent instruction, also add a "warning" field: one short sentence naming the rule/instruction it conflicts with. Still output the correct intent — the user decides whether to proceed. If there is no conflict, omit "warning".

Use the exact column label or key from the list above for every "column".
"How many" / "count" / "number of" rows → use "count" (NOT "filter").
"Unique / distinct values of a column" / "what values are in X" / "list the values" → use "unique" (NOT "filter").
"Show" / "find" / "see" rows → use "filter".
Determine / generate / fill / recompute the "New Item Group" (or "item group") from prefixes / Type / Category → use "item_group" (NEVER a batch, no matter how detailed the instructions).
Fill / match / change the "New Item Prefix" from the "New Item Group" (or "match item group and set new prefix", "change prefix as per the rules/table") → use "map_column" (NEVER a batch, no matter how long the pasted table).
Generate / create / fill the "New Part Number" (part numbers, part no, part #), however detailed the counter/revision rules → use "part_numbers" (NEVER set_value or a batch).
Any OTHER "fill/generate/compute/calculate column X" request whose logic the fixed actions can't express (running numbers, cross-row lookups, derived IDs, calculations, per-group numbering, parsing/formatting from other columns) → use "compute" with just the target column.

VALUE EXTRACTION — important: put ONLY the literal value into "value". Strip filler and context words that are not part of the value, such as "in data", "in the data", "in the sheet", "in the column", "in it", "records", "rows", "entries", and any surrounding quotes. For example, "how many item group have Harness in data" has the value "Harness" (NOT "Harness in data"). Never put the column name or trailing words inside the value.

If you are unsure or it isn't one of these actions, return {"action":"filter","where":[]}.

Examples:
User: how many rows have UOM containing ref
{"action":"count","where":[{"column":"UOM","op":"contains","value":"ref"}]}

User: how many items are harnesses
{"action":"count","where":[{"column":"Type","op":"eq","value":"Harness"}]}

User: give me the unique values of Type
{"action":"unique","column":"Type"}

User: replace NY with New York in the state column
{"action":"find_replace","column":"State","find":"NY","replace":"New York","match":"exact"}

User: set status to done where amount is empty
{"action":"set_value","column":"Status","value":"done","where":[{"column":"Amount","op":"blank"}]}

User: delete rows where country is Canada
{"action":"delete_rows","where":[{"column":"Country","op":"eq","value":"Canada"}]}

User: show me rows where email contains gmail
{"action":"filter","where":[{"column":"Email","op":"contains","value":"gmail"}]}

User: add a column called Notes
{"action":"add_column","label":"Notes"}

User: add a new column "New UOM" to the right of UOM
{"action":"add_column","label":"New UOM","after":"UOM"}

User: add a column Priority to the left of Status
{"action":"add_column","label":"Priority","before":"Status"}

User: make a new column "Item Group" after UOM and set it to CW where Type contains harness
{"action":"batch","steps":[{"action":"add_column","label":"Item Group","after":"UOM"},{"action":"set_value","column":"Item Group","value":"CW","where":[{"column":"Type","op":"contains","value":"harness"}]}]}

User: set Prefix to BW where Item Code starts with HMBW, and to FP where Item Code starts with HMFP
{"action":"batch","steps":[{"action":"set_value","column":"Prefix","value":"BW","where":[{"column":"Item Code","op":"starts_with","value":"HMBW"}]},{"action":"set_value","column":"Prefix","value":"FP","where":[{"column":"Item Code","op":"starts_with","value":"HMFP"}]}]}

User: determine the New Item Group based on the Item Code prefix, Item Name, Description, Type and Category. First check whether the Item Code starts with LMR400 and assign LMR Cable. If the prefix is HMOE, assign Overmolded Diode Matrix when Item Name or Description contains DIODE, otherwise Overmolded electronics. If the prefix is HMMC assign M series Overmolded. For other prefixes look up the FG Prefix sheet. If Type is TL assign tools. For non-FG items leave the group blank. For FG items, if Category contains BATTERY CABLE assign Battery Cables; Harness and HARNESSES rules; if Category is KITS assign Kits; otherwise leave blank.
{"action":"item_group"}

User: generate the new item group / fill the item group column / recompute item groups
{"action":"item_group"}

User: Fill the New Item Prefix for group using this table:
Braided Wires	BRW
Harness	HAR
LMR Cable	LMR
tools	TLS
{"action":"map_column","source":"New Item Group","target":"New Item Prefix","pairs":{"Braided Wires":"BRW","Harness":"HAR","LMR Cable":"LMR","tools":"TLS"}}

User: match item group and set new prefix as per the table in my rules
{"action":"map_column","source":"New Item Group","target":"New Item Prefix","pairs":{"<copy EVERY row of the rules table: group -> code>":"..."}}

User: Generate part numbers in the New Part Number column … PREFIX-2600001 … global counter … Revision 0 base … revision suffix -001 … (any length of rules)
{"action":"part_numbers"}

User: how many item group have Harness in data
{"action":"count","where":[{"column":"New Item Group","op":"eq","value":"Harness"}]}

User: how many rows have UOM EA in the sheet
{"action":"count","where":[{"column":"UOM","op":"eq","value":"EA"}]}`;
}

// Pull the first complete JSON object out of the model's reply, tolerating code
// fences and any prose before/after it. Scans braces (respecting strings) so a
// trailing sentence or a second object doesn't break parsing. Returns the parsed
// object, or null if nothing parseable is found (caller decides what to do).
function extractJson(text: string): any {
  let t = (text || "").trim();
  // drop ```json / ``` fences wherever they appear
  t = t.replace(/```+\s*json/gi, "").replace(/```+/g, "").trim();
  const start = t.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(t.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  // no balanced close found (truncated) — try the whole tail as a last resort
  try {
    return JSON.parse(t.slice(start));
  } catch {
    return null;
  }
}

function getClient(): { client: Anthropic; model: string } {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("The assistant isn't configured. Set ANTHROPIC_API_KEY on the server.");
  const model = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
  return { client: new Anthropic({ apiKey }), model };
}

const textOf = (m: any) =>
  (m?.content ?? [])
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("\n");

// DIVIDE: split a possibly multi-part request into atomic, one-change-each
// instructions. Returns [prompt] when it's already a single instruction or a
// single known job (count / unique / item_group / map_column / a pasted table),
// so the caller can use the normal single-intent path. This is the "divide" half
// of divide-and-conquer: each returned step is simple enough to convert with
// high accuracy, and the caller re-merges them into one previewed batch.
export async function planSteps(
  prompt: string,
  cols: Column[],
  rules?: string | null,
  history?: string[]
): Promise<string[]> {
  const { client, model } = getClient();
  const colList = cols.map((c) => `"${c.label}"`).join(", ");
  const rulesHint =
    rules && rules.trim()
      ? `\nThe owner's rules (may name conditions/values to apply) — read for meaning, keep as context:\n"""\n${rules.trim().slice(0, 8000)}\n"""\n`
      : "";
  const sys = `You split a spreadsheet-editing request into an ordered list of ATOMIC steps for a data assistant. Each step is EXACTLY ONE change or question, written as a short, clear, self-contained plain-English instruction. Preserve the user's column names and values VERBATIM. Do NOT solve, compute, merge or rephrase the meaning — only divide.

Keep as a SINGLE step (never split these):
- generating / determining / filling the "New Item Group"
- filling / matching the "New Item Prefix" from the item group (or "set new prefix per the rules/table")
- a "how many" / count question
- listing unique / distinct values of a column
- any single instruction that already does one thing
- a pasted mapping / lookup table belongs to the ONE step that uses it, never split row by row

Split when the request clearly contains SEPARATE instructions — joined by "and", "then", "also", "after that", semicolons, new lines, or a numbered/bulleted list (e.g. "set A to 1 where X, set B to 2 where Y, and delete rows where Z" → three steps).

Columns in this sheet: ${colList || "(none)"}.${rulesHint}
Return ONLY JSON: {"steps":["step one","step two", ...]}. One element = the whole request if it's already single.`;

  try {
    const msg = await client.messages.create({
      model,
      max_tokens: 4096,
      system: [{ type: "text", text: sys, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: prompt }],
    });
    const data = extractJson(textOf(msg));
    const steps = Array.isArray(data?.steps) ? data.steps.map((s: any) => String(s).trim()).filter(Boolean) : [];
    return steps.length ? steps : [prompt];
  } catch {
    return [prompt]; // planner failed — fall back to the single path
  }
}

// Call the model. Returns the raw parsed JSON (validate it with validateIntent).
// Defaults to the cheapest current model (Claude Haiku 5.5). For the most
// accurate understanding of loose, human phrasing, set ANTHROPIC_MODEL to a
// stronger model (e.g. claude-sonnet-5-5).
export async function nlToIntent(
  prompt: string,
  cols: Column[],
  rules?: string | null,
  history?: string[]
): Promise<any> {
  const { client, model } = getClient();
  const sys = systemPrompt(cols, rules, history);

  let msg;
  try {
    msg = await client.messages.create({
      model,
      // Generous ceiling so even a long, multi-step request serializes fully
      // instead of being cut off mid-JSON (the old 400-token cap was the cause
      // of "I couldn't turn that into an action" on lengthy prompts). The reply
      // is still just one JSON object, so normal requests stay cheap.
      max_tokens: 4096,
      // Prompt caching: the system prompt (instructions + examples + this
      // dataset's columns) is identical for every assistant command on the same
      // dataset, so caching it means repeat commands within ~5 min only pay ~10%
      // for that part instead of 100%.
      system: [{ type: "text", text: sys, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: prompt }],
    });
  } catch (e: any) {
    const m = String(e?.message || "");
    if (e?.status === 404 || /not.?found|was retired|model:/i.test(m)) {
      throw new Error(
        `The AI model "${model}" isn't available. Set ANTHROPIC_MODEL in your .env.local to a current model id (e.g. claude-haiku-5-5), then restart.`
      );
    }
    if (e?.status === 401) throw new Error("Your ANTHROPIC_API_KEY was rejected. Check it in .env.local and restart.");
    throw new Error(m || "The assistant request failed.");
  }

  let data = extractJson(textOf(msg));
  if (data) return data;

  // Repair pass: the model added prose or produced slightly malformed JSON.
  // Ask it once more to emit ONLY the JSON. Runs only on the rare failure path.
  try {
    const fix = await client.messages.create({
      model,
      max_tokens: 4096,
      system: [
        {
          type: "text",
          text: "You output exactly ONE valid, minified JSON object and nothing else — no prose, no code fences. If given a near-miss, correct it. If given a request, answer it as the single best JSON object.",
        },
      ],
      messages: [
        { role: "user", content: `Instructions:\n${sys}\n\nUser request:\n${prompt}\n\nReturn only the JSON object.` },
      ],
    });
    data = extractJson(textOf(fix));
  } catch {
    /* fall through to the friendly error */
  }
  if (data) return data;

  throw new Error(
    "I couldn't turn that into an action. Try wording it as a clear change (what to set, and on which rows), or ask it in two shorter steps."
  );
}

// Write ONE read-only PostgreSQL SELECT that computes the target column. The
// query runs against a scoped `rows` CTE and must return (id, value). Pass
// fixError to ask the model to repair a query the database rejected.
export async function generateTransformSql(
  prompt: string,
  cols: Column[],
  targetKey: string,
  fixError?: string
): Promise<string> {
  const { client, model } = getClient();
  const schema = cols.map((c) => `  - "${c.label}"  ->  data->>'${c.key}'`).join("\n");
  const targetLabel = cols.find((c) => c.key === targetKey)?.label ?? targetKey;
  const sys = `You write ONE read-only PostgreSQL SELECT that fills a spreadsheet column. Output ONLY JSON: {"sql":"<your single SELECT>"}.

A CTE named "rows" is already defined for you (do not redefine it). Its columns:
  - id (uuid)          the row id — you must return this
  - data (jsonb)       the row's cell values
  - row_index (bigint) the row's position in the sheet (use it for ordering / sequential logic)
  - status (text)
Read any sheet column as TEXT with data->>'<key>'. The columns:
${schema}

Fill the column "${targetLabel}" (key: ${targetKey}).

Return EXACTLY two columns, aliased:
  - id    = the row's id (rows.id)
  - value = the new TEXT value for "${targetLabel}"
Return ONLY the rows that should change; omit rows that must keep their current value.

You MAY use: SELECT / WITH (sub-CTEs are fine), the "rows" CTE joined to itself for cross-row logic, window functions (row_number() over (order by row_index), count(*), etc.), CASE, arithmetic, casts, and string functions (lpad, split_part, regexp_replace, trim, upper, …).
You MUST NOT: reference any table other than "rows"; use INSERT/UPDATE/DELETE or any DDL; use ';'; write more than one statement; use pg_* or information_schema.

Parse numbers from text carefully: guard first, e.g. case when trim(data->>'revision') ~ '^[0-9]+$' then (data->>'revision')::int end.
Give every intermediate CTE a lowercase name that is NOT a reserved word. Reference "rows" for the base data.`;

  const msg = await client.messages.create({
    model,
    max_tokens: 4096,
    system: [{ type: "text", text: sys + (fixError ? `\n\nYour previous query failed with this database error. Fix it:\n${fixError}` : "") }],
    messages: [{ role: "user", content: prompt }],
  });
  const data = extractJson(textOf(msg));
  const sql = data && typeof data.sql === "string" ? data.sql.trim() : "";
  if (!sql) throw new Error("I couldn't turn that into a transform. Try describing the rule more concretely.");
  return sql;
}
