# Advanced Data Import Tool

Import large spreadsheets (Excel or Google Sheets), store them in Postgres (Supabase),
and review/clean them with your team: paginated grid, per‑column filters, inline editing,
a review‑status column, collaborative notes with @mentions, granular sharing, and an AI
assistant that turns plain English into safe, previewed data changes.

Built with **Next.js 16 (App Router) + React 19 + TypeScript + Tailwind** on the front, **Supabase
(Postgres + Auth + Row Level Security + Realtime)** on the back.

---

## Table of contents

1. [What it does](#1-what-it-does)
2. [How it's built (architecture + key decisions)](#2-how-its-built)
3. [Prerequisites](#3-prerequisites)
4. [Set up Supabase (your database + auth)](#4-set-up-supabase)
5. [Set up Google sign‑in](#5-set-up-google-sign-in)
6. [Configure and run locally](#6-configure-and-run-locally)
7. [How the pieces connect (data flow)](#7-data-flow)
8. [Permissions model](#8-permissions-model)
9. [The AI assistant](#9-the-ai-assistant)
10. [Test cases (verify everything works)](#10-test-cases)
11. [Deploy to a server](#11-deploy)
12. [Scaling & production hardening](#12-scaling--hardening)
13. [Troubleshooting](#13-troubleshooting)
14. [Security notes](#14-security-notes)

---

## 1. What it does

- **Google‑only sign‑in.** No access without a Google account.
- **Import from Excel (`.xlsx/.xls/.csv`) or a Google Sheets link.**
  - A Google Sheet that isn't link‑shared returns a clear access error.
  - **Header validation** runs before anything is stored: an empty header row is blocked;
    blank/duplicate headers are auto‑fixed with a warning.
- **Preview** the first 30 rows before committing.
- **Commit** writes every row into Supabase (batched, so 100k‑row files don't choke).
- **Grid view** built for big data:
  - **Server‑side pagination** (25/50/100/250 per page) — only the current page is ever loaded,
    so a 100k‑row sheet opens instantly.
  - **Per‑column filters** right under each header.
  - **Inline editing** — change a cell, it saves to the database.
  - **Status column** we add to every dataset: *blank · To Review · Has Question · Fixed*.
- **Collaboration**
  - **Share** a dataset by email with *view / edit / admin* access.
  - **Notes** panel with **@mentions**; updates appear live (Realtime).
  - Edits by one person appear live for everyone else.
- **AI assistant**
  - Static, token‑free quick questions (row counts, blanks, top values…).
  - Free‑form instructions: *find & replace, set/clear values, delete rows, add/remove columns,
    filter*. The AI only produces a tiny validated JSON "intent"; **it never writes or runs SQL**.
    Every change **previews the affected row count first** and is applied only on your confirm.

---

## 2. How it's built

### Storage model — one JSONB row per spreadsheet row

Uploaded sheets have arbitrary columns, so instead of creating a new SQL table per sheet
(which needs risky dynamic DDL), every row is stored in one uniform table:

```
dataset_rows(id, dataset_id, row_index, data JSONB, status, …)
```

`data` holds the cells as `{ "column_key": "value" }`. Header labels are slugified to safe keys
(`"First Name"` → `first_name`), and the ordered column list + labels live on `datasets.columns`.

Why: uniform **Row Level Security**, no dynamic table creation, and the AI's job becomes tiny and
safe (it always targets one known table, varying only the JSONB predicates).

### The AI → **intent JSON** → parameterised SQL pipeline (the important bit)

You asked for "AI converts the prompt to SQL." Running AI‑written SQL against a production
database is a serious injection/data‑loss risk and burns tokens. This project uses a safer,
cheaper design that gives the same result:

1. The model converts the sentence into a **small strict JSON object** (an "intent") such as
   `{"action":"find_replace","column":"state","find":"NY","replace":"New York","match":"exact"}`.
2. The server **validates** it: the action must be whitelisted, and every column must exist in
   the dataset.
3. The Postgres function `apply_operation` turns that validated intent into **parameterised SQL**
   (`format(..., %L)`), scoped to the one dataset, and **previews** the affected rows before applying.

Result: ~1 tiny model call per request, high accuracy, and **SQL injection is impossible** because
the model's text is never executed — only your own parameterised statements are.

### Server-side writes use the service-role key

Reads and all client-side actions run **as the signed-in user under RLS** (and through
`SECURITY DEFINER` functions that do their own permission checks). Server-side database work
— creating a dataset, bulk-inserting rows — uses the **service-role key**, because the SSR cookie
helper doesn't reliably attach the user's token to server database requests. Each server route
still verifies the user and enforces ownership in code, and the key is only ever used on the server
(never sent to the browser).

---

## 3. Prerequisites

- **Node.js 18.17+** (check with `node -v`).
- A free **Supabase** account → <https://supabase.com>.
- A **Google Cloud** account (for the OAuth sign‑in) → <https://console.cloud.google.com>.
- An **Anthropic API key** for the assistant → <https://console.anthropic.com>
  (any LLM works; see [§9](#9-the-ai-assistant) to swap providers).

---

## 4. Set up Supabase

1. **Create a project** at <https://supabase.com/dashboard>. Pick a region near you and set a
   database password.
2. **Run the schema.** In the dashboard open **SQL Editor → New query**, paste the entire contents
   of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**. This creates the tables, Row
   Level Security policies, the permission helpers, the safe mutation functions, and the AI
   `apply_operation` engine, and turns on Realtime. It's safe to re‑run.
   **On a fresh project, `schema.sql` already contains everything — you're done.**
   If you set the project up earlier, also run the incremental migrations in order, the same way:
   [`update.sql`](supabase/update.sql) (email invites + search-speed indexes),
   [`update2.sql`](supabase/update2.sql) (public "anyone signed in" access + AI rules),
   [`update3.sql`](supabase/update3.sql) (prompt history + starts/ends-with),
   [`update4.sql`](supabase/update4.sql) (unique-value listing),
   [`update5.sql`](supabase/update5.sql) (**the “New Item Group” generator** — see §9a),
   [`update6.sql`](supabase/update6.sql) (reliable delete for large sheets), and
   [`update7.sql`](supabase/update7.sql) (**fill New Item Prefix from the group** — see §9a).
   Each is additive and safe to re-run. Re-run `update.sql` after importing a big new sheet so its
   columns get search indexes too.
3. **Grab your keys.** Go to **Project Settings → API** and copy:
   - **Project URL** → `NEXT_PUBLIC_SUPABASE_URL`
   - **anon public** key → `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - **service_role** secret → `SUPABASE_SERVICE_ROLE_KEY` (server-only; keep it secret)

---

## 5. Set up Google sign‑in

**In Google Cloud Console:**

1. Create (or pick) a project.
2. **APIs & Services → OAuth consent screen** → choose **External**, fill in an app name and your
   email, and save. (While it's in "Testing", add your own Google address under **Test users**.)
3. **APIs & Services → Credentials → Create Credentials → OAuth client ID** → **Web application**.
4. Under **Authorized redirect URIs** add your Supabase callback:
   ```
   https://<YOUR-PROJECT-REF>.supabase.co/auth/v1/callback
   ```
   (Find `<YOUR-PROJECT-REF>` in your Supabase Project URL.)
5. Copy the generated **Client ID** and **Client secret**.

**In Supabase:**

6. **Authentication → Providers → Google** → enable it, paste the **Client ID** and **Client
   secret**, save.
7. **Authentication → URL Configuration**:
   - **Site URL**: `http://localhost:3000` (change to your real domain in production).
   - **Redirect URLs**: add `http://localhost:3000/**` (and your production URL later, e.g.
     `https://yourapp.com/**`).

That's it — the app uses Supabase Auth, which brokers the Google login for you.

---

## 6. Configure and run locally

```bash
# 1. install
npm install

# 2. create your env file from the template, then fill in the values
cp .env.local.example .env.local
#    -> SUPABASE_URL, ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY

# 3. run
npm run dev
```

Open <http://localhost:3000>, sign in with Google, and import a sheet.

> **`ANTHROPIC_MODEL`** — defaults to `claude-haiku-5-5`, the cheapest current model and plenty for
> this (each assistant call only emits a tiny JSON object). Model ids change over time, so if you get
> a "model … was not found / retired" error, pick a current id from
> <https://platform.claude.com/docs/en/about-claude/models/overview>. The free‑form assistant won't
> work until `ANTHROPIC_API_KEY` is set, but everything else (import, grid, filters, editing, status,
> notes, sharing, and the static quick questions) works without it.

---

## 7. Data flow

```
                    ┌─────────────── Browser (Next.js) ───────────────┐
  Excel file  ─────▶│ parsed with SheetJS → preview → chunked upload  │
  Google link ─────▶│ /api/sheet/preview (server fetches CSV)         │
                    └───────────────┬───────────────┬─────────────────┘
                                    │               │
                 create dataset     │               │  read page / filter / edit
                 + insert rows       ▼               ▼  (as the user, under RLS)
                          ┌──────────────────────────────────────────┐
                          │             Supabase Postgres            │
                          │  datasets · dataset_rows · shares · notes │
                          │  RLS + update_cell/set_status + Realtime  │
                          │  apply_operation  ◀── AI intent JSON      │
                          └──────────────────────────────────────────┘
```

- **Reads** (grid pages, filters, counts) go **straight from the browser** to Supabase and are
  constrained by RLS — fast and simple.
- **Writes** go through small server routes or `SECURITY DEFINER` functions that validate
  permission and columns.
- **Imports** are batched (2,000 rows/request) with a progress bar.

---

## 8. Permissions model

| Level  | See data | Edit cells / status | Add / remove columns | Share & manage access |
|--------|:--------:|:-------------------:|:--------------------:|:---------------------:|
| owner  | ✅       | ✅                  | ✅                   | ✅                    |
| admin  | ✅       | ✅                  | ✅                   | —                     |
| edit   | ✅       | ✅                  | —                    | —                     |
| view   | ✅       | status only¹        | —                    | —                     |

¹ Reviewers with *view* can set a row's **Status** and leave **Notes** (so they can flag issues),
but cannot change the underlying data.

All of this is enforced in the database by RLS + `SECURITY DEFINER` functions, **not** just in the
UI — a view‑only user literally cannot write data even if they call the API directly.

---

## 9. The AI assistant

**Static quick questions** (chips) run as plain Supabase queries — **zero tokens**: total rows,
rows to review, rows with questions, blanks in the first column, top values.

**Free‑form** supports these actions (model → validated intent → previewed SQL):

| You type… | Action |
|---|---|
| "replace NY with New York in State" | `find_replace` |
| "set Status to done where Amount is empty" | `set_value` + condition |
| "clear the Notes column" | `clear_value` |
| "delete rows where Country is Canada" | `delete_rows` |
| "add a column called Reviewed" | `add_column` |
| "remove the Fax column" | `delete_column` |
| "show rows where email contains gmail" | `filter` (view only, no data change) |

Every data‑changing instruction shows **"This will affect N rows"** and is applied only when you
click **Apply change**.

**Swapping the AI provider:** the only AI code is `nlToIntent()` in `src/lib/intent.ts`. Replace the
Anthropic call with OpenAI/Gemini/local — keep the same strict system prompt and return the parsed
JSON. Nothing else changes.

---

## 9a. Generate the "New Item Group" (your spreadsheet formula, made universal)

Your Google Sheet had a long `ARRAYFORMULA`/`LET` formula in **New Item Group** that reads the Item
Code prefix, the Type, the Category and a *FG Prefix* lookup table to decide each row's group. That
formula is now built into the tool as a **server-side generator** so it runs over all 82k rows in a
single statement — no per-row recalculation, no AI tokens, and it's **re-runnable** whenever data
changes. (Requires `update5.sql`.)

**Open it:** press **Ctrl/Cmd + Shift + D** to reveal the developer tools, then click **Item Group**
(owner/admin only — same place as **AI rules**).

**Use it:**
1. **Map the columns.** The panel auto-detects which of your columns is the Item Code, Type
   (RM/FG/TL…), Category, Item Name, Description, the plain "Type" column, and the target. Fix any
   guess with the dropdowns. Only **Item Code**, **Type** and **target** are required.
2. **Paste the prefix → group lookup** (your old *FG Prefix* tab), one per line:
   `HMBW = Braided Wires`. Pasting the tab/comma rows directly works too; a 3-column paste of
   *Group · Current Prefix · New Prefix* is read as *CurrentPrefix → Group*.
3. **Preview** → it shows how many rows will change and a sample of `Item Code · from → to`.
4. **Generate** → writes the values to every row and refreshes the grid. The mapping and lookup are
   saved on the dataset, so next time you just open and re-run.

**The logic it reproduces (identical to the formula):**
- `tok` = the leading A–Z letters of the (upper-cased) Item Code.
- `LMR400…` → `LMR Cable`; `HMOE` → `Overmolded Diode Matrix` if the name/description contains
  "DIODE" else `Overmolded electronics`; `HMMC` → `M series Overmolded`; otherwise `tok` looked up in
  your prefix table.
- Only **FG** rows take a group (`TL` → `tools`, everything else → blank); within FG, a Category
  containing `BATTERY CABLE` → `Battery Cables`, the prefix hit wins next, then the `Harness` and
  `Kits` special cases.

There's an **"only fill rows where the group is currently blank"** option if you don't want to
overwrite values a human already set.

### One table, two fills (New Item Group **and** New Item Prefix)

Your `Item Group · Current Prefix · New Prefix` table drives both directions, so you paste it **once**
in the Item Group panel and click **Save table**:

- **Current Prefix → Item Group** fills **New Item Group** (the generator above).
- **Item Group → New Prefix** fills **New Item Prefix**.

To fill the prefixes, just tell the Assistant *"match the item group and set the new prefix"* (or
*"fill the New Item Prefix from the Item Group"*). It looks each row's New Item Group up in the saved
table and writes the New Prefix — one exact server-side pass, preview the count → **Apply change**.
This is why a 19-row pasted table no longer returns *"I couldn't turn that into an action."*: the
table lives in the saved settings, not in the AI's reply.

> Note: a few of your rows map one Current Prefix to two groups (HMMC → *M series Overmolded* **and**
> *PPE Electrical*; HMOE → *Diode Matrix* **and** *electronics*). Because the prefix fill keys off the
> **Item Group** (not the code prefix), those stay unambiguous — each group has exactly one New Prefix.

### Or just ask the Assistant

You don't have to open the panel every time. Once the column mapping and prefix list are set (the
panel saves them on the dataset), you can type the whole thing into the **Assistant** —
*"determine the New Item Group based on the Item Code prefix, Type and Category… LMR400 → LMR Cable,
HMOE → …"* — or simply **"generate the new item group"**. The assistant recognises it as one action
and runs the exact same server-side pass (preview the count → **Apply change**). It does **not** try
to turn your paragraph into dozens of steps, so a long, detailed instruction can't overflow or fail —
that's why a lengthy prompt used to return *"I couldn't turn that into an action."* and now doesn't.

---

## 10. Test cases

Run through these to confirm everything works. (Owner = account A; collaborator = account B.)

### Authentication
- [ ] Visiting `/` while signed out redirects to `/login`.
- [ ] "Continue with Google" signs you in and lands on the dashboard.
- [ ] Sign out returns to `/login`; the back button doesn't expose data.

### Import — Excel
- [ ] Upload a normal `.xlsx` → preview shows the first 30 rows and correct headers.
- [ ] Upload a `.csv` → same.
- [ ] Upload a file whose **first row is empty** → **blocked** with an error; "Import" is disabled.
- [ ] Upload a file with **duplicate** headers → warning shown, import still allowed, keys made unique.
- [ ] Import a **large file (~100k rows)** → progress bar advances; dataset opens afterward.

### Import — Google Sheet
- [ ] Paste a **link‑shared** sheet URL → preview loads.
- [ ] Paste a **private** (not shared) sheet URL → clear "isn't accessible / set to Anyone with the link" error.
- [ ] Paste a non‑Google URL → "doesn't look like a Google Sheets link" error.
- [ ] A sheet with a specific tab (`#gid=...`) imports **that tab**.

### Grid, pagination, filters
- [ ] Open a dataset → first page loads immediately regardless of total size.
- [ ] Change rows‑per‑page → page resets and reloads.
- [ ] Next/Prev and the "jump to page" box work; counts are correct.
- [ ] Type in a column filter → only matching rows show; total updates; clearing restores all.
- [ ] "Clear filters" resets every column filter.

### Editing & status
- [ ] Edit a cell, press Enter/blur → value persists after refresh.
- [ ] Press Escape mid‑edit → reverts.
- [ ] Change a row's **Status** → persists; colour updates.

### Sharing & permissions
- [ ] As owner, **Share** with B as **view** → B sees the dataset on their dashboard.
- [ ] B (view) **cannot** edit a cell (change is rejected) but **can** set Status and add Notes.
- [ ] Change B to **edit** → B can now edit cells.
- [ ] B (edit) does **not** see a Share button and **cannot** add/remove columns.
- [ ] Change B to **admin** → B can add/remove columns.
- [ ] Remove B's access → the dataset disappears from B's dashboard; direct URL shows not‑found.
- [ ] Sharing with an email that has **never signed in** → "ask them to sign in once" message.

### Notes & mentions (open the same dataset in two browsers)
- [ ] Post a note in A → it appears in B **without refreshing** (Realtime).
- [ ] @mention B via the chip → the mention is highlighted; `mentions` is stored.

### Realtime data sync
- [ ] A edits a cell → B's grid refreshes to show it within ~1s.

### AI assistant — reads (no tokens)
- [ ] "How many rows total?" → correct count.
- [ ] "Blank cells in <col>" → correct count.
- [ ] "Top values in <col>" → a sampled frequency list.

### AI assistant — changes (preview then apply)
- [ ] "replace X with Y in <col>" → preview shows affected count; **Apply** updates those cells.
- [ ] "set <col> to Z where <other> is empty" → only matching rows change.
- [ ] "delete rows where <col> is <value>" → preview count correct; **Apply** removes them; total drops.
- [ ] "add a column called Reviewed" → new column appears in the grid header.
- [ ] "remove the <col> column" → column disappears.
- [ ] "show rows where <col> contains <text>" → grid filters (no data change, no Apply step).
- [ ] Reference a **non‑existent column** → friendly error listing real columns.
- [ ] As a **view‑only** user, a change instruction is refused.

### New Item Group generator (Ctrl/Cmd+Shift+D → **Item Group**)
- [ ] Panel opens for owner/admin only; it **auto-fills** the column dropdowns from your headers.
- [ ] Paste a few `PREFIX = Group` lines → the entry count updates.
- [ ] **Preview** shows "N rows will change" and a sample of `Item Code · from → to`.
- [ ] A row whose code starts `LMR400` previews as **LMR Cable**; an `HMOE…` code with "DIODE" in the
      name/description → **Overmolded Diode Matrix**; `HMMC…` → **M series Overmolded**.
- [ ] A non-FG, non-TL row (e.g. Type `RM`) → blank; a `TL` row → **tools**.
- [ ] **Generate** writes the values and the grid refreshes without a manual reload.
- [ ] Tick **only fill blank** → re-running leaves rows that already had a group untouched.
- [ ] Re-open the panel later → your mapping and prefix lookup are still there (saved on the dataset).
- [ ] A **view-only** user sees the generate buttons disabled / is refused by the server.
- [ ] In the **Assistant**, paste a long "determine the New Item Group based on…" paragraph → it
      returns a single **item_group** action with a row count (not the old "couldn't turn that into an
      action" error), and **Apply** fills the column.
- [ ] Typing just **"generate the new item group"** does the same thing.
- [ ] In the Item Group panel, paste the 3-column `Item Group · Current Prefix · New Prefix` table →
      the header shows both counts (prefix→group and group→new prefix); click **Save table**.
- [ ] In the Assistant, type **"match the item group and set the new prefix"** → one **map_column**
      action with a row count (not the "couldn't turn that into an action" error); **Apply** fills the
      New Item Prefix. Rows whose New Item Group is "Harness" get "HA", "Braided Wires" → "BW", etc.
- [ ] Ask it before saving a table → it tells you to paste and Save the table first (no crash).
- [ ] Put a **2-column** `Item Group → New Prefix` table (e.g. `Harness⇥HAR`) in **AI rules**, then ask
      "set the new prefix from the item group" → it uses the table from the rules (no "I don't have a
      prefix table" error). A header row and prose lines mixed in are handled.
- [ ] Start a long assistant job, **close** the panel, reopen → it's still running / its result is
      there (the panel stays mounted, so nothing is lost).
- [ ] Type a column filter → results appear on the **first** try (rows load independently of the
      exact count, which catches up after).

### Rename & delete
- [ ] On the dataset page, hover the title → a pencil appears (owner/admin). Click it, type a new
      name, press **Enter** (or the check) → the title updates and sticks after a refresh. **Esc**
      cancels. A view-only user sees no pencil.
- [ ] Delete an **82k-row** sheet (from the card or the dataset page) → it finishes instead of failing
      with *"canceling statement due to statement timeout."*
- [ ] A non-owner cannot delete (no button; the server refuses `delete_dataset` anyway).

### Assistant robustness
- [ ] Paste a very long, multi-paragraph instruction → it still returns an action (the model reply is
      no longer capped at 400 tokens, and JSON is parsed even with stray prose around it).
- [ ] Type a few lines in the chat box → the box **grows** as you type (up to a limit, then scrolls);
      **Enter** sends, **Shift+Enter** makes a new line; it shrinks back after sending.
- [ ] Put a rule in plain English in **AI rules** (typed or uploaded .txt/.docx), e.g. "anything whose
      name has HARNESS should be grouped as Harness" → the assistant honours its meaning.
- [ ] Run a couple of commands, **close** the Assistant, reopen it → the recent conversation is still
      there (last ~10 exchanges, per browser). **Clear** empties it.
- [ ] Paste your `Item Group · Current Prefix · New Prefix` table **directly in the chat** with
      "match the item group and set the new prefix" → it uses the pasted table (no "save it in the
      panel first" message needed). A normal sentence with commas is **not** mistaken for a table.

### Case sensitivity & filters
- [ ] "how many rows where New Item Group is Harness" and "...is harness" give the **same** count
      (case ignored by default). Quoting — "...is 'Harness'" — forces an exact, case-sensitive match.
- [ ] A column filter with a literal `%` or `_` in it matches that character (no longer treated as a
      wildcard).
- [ ] While a search is running (the "Searching…" overlay), the per-column filter boxes and the Clear
      buttons are **disabled** — you can't change them mid-search.
- [ ] Open **AI rules** → "How to write rules & prompts…" and the Assistant's "Tips for accurate
      results" both show guidance.

### Safety
- [ ] Try a nonsense/destructive prompt ("drop everything", SQL in the box) → it's interpreted as a
      normal intent or refused; **no raw SQL is ever executed**.

---

## 11. Deploy

### Recommended: Vercel (app) + Supabase (already hosted)

1. Push this repo to GitHub.
2. In **Vercel → New Project**, import the repo (framework auto‑detected as Next.js).
3. Add **Environment Variables** (Project → Settings → Environment Variables):
   `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `ANTHROPIC_API_KEY`,
   `ANTHROPIC_MODEL`, and `NEXT_PUBLIC_SITE_URL=https://your-vercel-domain`.
4. Deploy.
5. Back in **Supabase → Authentication → URL Configuration**, set **Site URL** to your Vercel domain
   and add `https://your-domain/**` to **Redirect URLs**. (The Google redirect URI in Google Cloud
   stays the Supabase callback — no change needed.)

### Alternative: your own server (Docker)

```dockerfile
# Dockerfile
FROM node:20-alpine AS base
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
EXPOSE 3000
CMD ["npm", "start"]
```

```bash
docker build -t data-import .
docker run -p 3000:3000 --env-file .env.local data-import
```

Put it behind Nginx/Caddy with TLS, and point your domain at it. Supabase stays as your managed
database (or self‑host Supabase separately if you must).

> **Large imports on serverless:** Vercel/serverless functions have execution‑time and memory
> limits. Importing very large Google Sheets in one request can time out. For files beyond
> ~50k rows in production, see [§12](#12-scaling--hardening) (upload to Storage + background worker).
> Local/VPS deployments don't hit these limits.

---

## 12. Scaling & hardening

The current build is a solid foundation. For heavy production use, add:

- **Very large imports (100k+ in prod):** upload the file to **Supabase Storage**, then process it
  with a **Supabase Edge Function / queue worker** using Postgres `COPY` instead of row batches.
- **Faster filtering at scale:** add a `pg_trgm` GIN expression index per hot column
  (`create index on dataset_rows using gin ((data->>'email') gin_trgm_ops)`), or switch very large
  datasets to a real table‑per‑sheet. For deep pages, swap OFFSET pagination for **keyset** paging.
- **Typed columns:** today cells are stored/sorted as text. Add per‑column types (number/date) for
  correct sorting and validation.
- **Notifications:** on @mention, send email/Slack (a DB trigger → Edge Function).
- **Audit log & undo:** record each `apply_operation` with a before/after snapshot so bulk changes
  can be reverted.
- **Private Google Sheets:** request the Google Sheets OAuth scope at sign‑in and read via the
  Sheets API with the user's token (instead of the public CSV export).

---

## 13. Troubleshooting

- **"redirect_uri_mismatch" on Google login** → the redirect URI in Google Cloud must be exactly
  `https://<ref>.supabase.co/auth/v1/callback`.
- **Login loops / lands on `/login?error=auth`** → add your app URL to Supabase **Redirect URLs**,
  and make sure **Site URL** matches where you're running.
- **Google Sheet "isn't accessible"** → set the sheet's General access to **Anyone with the link**.
- **Assistant says "isn't configured"** → set `ANTHROPIC_API_KEY` (and restart `npm run dev`).
- **Realtime not updating** → confirm `schema.sql` ran fully (it adds the tables to the
  `supabase_realtime` publication) and that RLS lets the viewer see the rows.
- **"new row violates row-level security policy for table datasets"** on import → set
  `SUPABASE_SERVICE_ROLE_KEY` in `.env.local` (Supabase → Settings → API → service_role) and restart.
- **A view‑only user can't edit** → that's correct; give them **edit** access to change data.

---

## 14. Security notes

- **Keep Next.js patched.** This project targets **Next.js 16 + React 19**. Run `npm outdated` and
  apply patch/minor updates periodically. `cookies()` and route `params` are async on this version,
  and the session middleware lives in `src/proxy.ts` (Next 16's renamed `middleware`).
- **SheetJS (`xlsx`)** on npm can lag behind security fixes. For production, consider installing the
  latest build from SheetJS's own registry (<https://cdn.sheetjs.com>) per their docs.
- **RLS is the source of truth.** The UI hides what you can't do, but the database enforces it.
- **The service-role key is server-only.** It's used in route handlers / server components for
  privileged writes and reads, and is never imported into client code or exposed to the browser.

---

Built as a runnable foundation — import, review, collaborate, and let the assistant do the tedious
edits, with correctness and safety first.
