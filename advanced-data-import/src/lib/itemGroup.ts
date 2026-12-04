import type { Column } from "./types";

// Which column plays each role in the "New Item Group" formula.
export type ItemGroupFields = {
  code: string;
  name: string;
  description: string;
  type_main: string; // the "Type (RM, FG, TL …)" column
  type_sub: string; // the plain "Type" column (holds "Harness")
  category: string;
  target: string; // where the result is written (New Item Group)
  prefix: string; // the "New Item Prefix" column (filled from the item group)
};

const norm = (s: string) => s.toLowerCase().trim();

// Guess each role from the header labels. Used by the Item Group panel and the
// assistant so both agree without the user re-mapping every time.
export function detectFields(columns: Column[]): ItemGroupFields {
  const find = (pred: (l: string) => boolean) => columns.find((c) => pred(norm(c.label)))?.key ?? "";

  const code =
    columns.find((c) => norm(c.label) === "item code")?.key ||
    columns.find((c) => /item code/.test(norm(c.label)) && !/(w\/o|without|rev)/.test(norm(c.label)))?.key ||
    find((l) => /\bcode\b/.test(l));

  const target =
    columns.find((c) => /new item group/.test(norm(c.label)))?.key ||
    columns.find((c) => /item group/.test(norm(c.label)))?.key ||
    find((l) => /\bgroup\b/.test(l));

  const typeMains = columns.filter((c) => /^type\b/.test(norm(c.label)) && /[(]|fg|rm|\bnp\b|tl/.test(norm(c.label)));
  const type_main = typeMains.sort((a, b) => b.label.length - a.label.length)[0]?.key || find((l) => l.startsWith("type"));

  const type_sub = columns.find((c) => norm(c.label) === "type" && c.key !== type_main)?.key || "";

  const name = find((l) => /item name|^name$|\bname\b/.test(l));
  const description = find((l) => /descrip|\bdesc\b/.test(l));
  const category = find((l) => /categ/.test(l));

  const prefix =
    columns.find((c) => /new item prefix/.test(norm(c.label)))?.key ||
    columns.find((c) => /item prefix/.test(norm(c.label)))?.key ||
    find((l) => /\bprefix\b/.test(l));

  return { code, name, description, type_main, type_sub, category, target, prefix };
}

export type PartNumberFields = {
  worev: string;
  itemcode: string;
  group: string;
  prefix: string;
  revision: string;
  target: string;
};

// Guess the columns the part-number generator needs, from their labels.
export function detectPartNumberFields(columns: Column[]): PartNumberFields {
  const find = (pred: (l: string) => boolean) => columns.find((c) => pred(norm(c.label)))?.key ?? "";
  const worev =
    columns.find((c) => /w\/o\s*rev|without\s*rev/.test(norm(c.label)))?.key || find((l) => /code/.test(l) && /rev/.test(l));
  // the FULL Item Code (with the revision text) — needed to spot "REV" on
  // alphabetic-revision rows. Must not be the "(w/o rev)" column.
  const itemcode =
    columns.find((c) => norm(c.label) === "item code")?.key ||
    find((l) => /item\s*code/.test(l) && !/w\/o|without/.test(l)) ||
    find((l) => /\bcode\b/.test(l) && !/w\/o|without/.test(l));
  const group =
    columns.find((c) => /new item group/.test(norm(c.label)))?.key || find((l) => /item group/.test(l)) || find((l) => /\bgroup\b/.test(l));
  const prefix =
    columns.find((c) => /new item prefix/.test(norm(c.label)))?.key || find((l) => /item prefix/.test(l)) || find((l) => /\bprefix\b/.test(l));
  const revision = columns.find((c) => norm(c.label) === "revision")?.key || find((l) => /\brevision\b/.test(l));
  const target = columns.find((c) => /new part number/.test(norm(c.label)))?.key || find((l) => /part\s*(number|no|#)/.test(l));
  return { worev, itemcode, group, prefix, revision, target };
}

// A short prefix code like BW, HAR, HMBW, LMR400 (letters/digits, no spaces).
const CODE = /^[A-Za-z0-9][A-Za-z0-9-]{0,9}$/;

function splitCells(line: string): string[] {
  let cells: string[];
  if (/\t/.test(line)) cells = line.split("\t");
  else if (line.includes(",")) cells = line.split(",");
  else if (/=|→|->|\|/.test(line)) cells = line.split(/=|→|->|\|/);
  else cells = line.split(/\s{2,}/); // 2+ spaces (single spaces inside a group name are kept)
  return cells.map((c) => c.trim());
}

const isHeader = (line: string) => /item\s*group/i.test(line) && /prefix/i.test(line);

// Parse a prefix table into BOTH directions, from any of these shapes:
//   3 cols: Item Group | Current Prefix | New Prefix
//   2 cols: Item Group | New Prefix        (what most users paste)
//   2 cols: Current Prefix | Item Group    (legacy)
// A header row ("Item Group ... Prefix") is used to assign columns when present.
// Every row is validated (codes must look like codes), so prose lines mixed into
// an AI-rules document are ignored instead of creating junk entries.
//   prefixMap      : CURRENT PREFIX -> Item Group   (drives New Item Group)
//   groupPrefixMap : Item Group     -> New Prefix   (drives New Item Prefix)
export function parsePrefixTable(text: string): {
  prefixMap: Record<string, string>;
  groupPrefixMap: Record<string, string>;
} {
  const prefixMap: Record<string, string> = {};
  const groupPrefixMap: Record<string, string> = {};
  const lines = text.split(/\r?\n/);

  // learn column roles from a header row, if there is one
  let gIdx = -1;
  let cIdx = -1;
  let nIdx = -1;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !isHeader(line)) continue;
    const cells = splitCells(line).map((c) => c.toLowerCase());
    gIdx = cells.findIndex((c) => /group/.test(c));
    cIdx = cells.findIndex((c) => /current/.test(c) && /prefix/.test(c));
    nIdx = cells.findIndex((c) => /new/.test(c) && /prefix/.test(c));
    if (nIdx === -1) nIdx = cells.findIndex((c, i) => /prefix/.test(c) && i !== cIdx);
    break;
  }
  const haveHeader = gIdx !== -1 && nIdx !== -1;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || isHeader(line)) continue;
    const cells = splitCells(line);
    const nonEmpty = cells.filter(Boolean);
    if (nonEmpty.length < 2) continue;

    let group = "";
    let current = "";
    let neu = "";

    if (haveHeader) {
      group = (cells[gIdx] ?? "").trim();
      current = cIdx >= 0 ? (cells[cIdx] ?? "").trim() : "";
      neu = nIdx >= 0 ? (cells[nIdx] ?? "").trim() : "";
    } else if (cells.length >= 3) {
      group = (cells[0] ?? "").trim();
      current = (cells[1] ?? "").trim();
      neu = (cells[2] ?? "").trim();
    } else {
      // 2 cells: one is a group name, one a short code. Group → code is the
      // common case; code → group is accepted too (legacy).
      const a = nonEmpty[0];
      const b = nonEmpty[1];
      if (CODE.test(b) && !CODE.test(a)) {
        group = a;
        neu = b;
      } else if (CODE.test(a) && !CODE.test(b)) {
        group = b;
        current = a; // "HMBW  Braided Wires" → current prefix → group
      } else {
        group = a;
        neu = b;
      }
    }

    if (group && current && CODE.test(current)) prefixMap[current.toUpperCase()] = group;
    if (group && neu && CODE.test(neu)) groupPrefixMap[group] = neu;
  }
  return { prefixMap, groupPrefixMap };
}

// Pull a table out of free-form text (a chat prompt or an AI-rules document),
// but only trust it when at least two valid rows parsed — so a stray sentence is
// never mistaken for a table. Per-row validation already rejects prose lines.
export function extractInlineTable(text: string): {
  prefixMap: Record<string, string>;
  groupPrefixMap: Record<string, string>;
} {
  const { prefixMap, groupPrefixMap } = parsePrefixTable(text || "");
  return {
    prefixMap: Object.keys(prefixMap).length >= 2 ? prefixMap : {},
    groupPrefixMap: Object.keys(groupPrefixMap).length >= 2 ? groupPrefixMap : {},
  };
}
