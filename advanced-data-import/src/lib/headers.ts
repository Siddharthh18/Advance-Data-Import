import type { Column } from "./types";

// Turn a header label into a safe JSONB key: lowercase, a-z 0-9 _ only, unique.
export function sanitizeKey(label: string, taken: Set<string>): string {
  let key = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!key) key = "column";
  let final = key;
  let i = 2;
  while (taken.has(final)) final = `${key}_${i++}`;
  taken.add(final);
  return final;
}

// Build the ordered column list from the sheet's first row.
export function buildColumns(headerRow: unknown[]): Column[] {
  const taken = new Set<string>();
  return headerRow.map((h, idx) => {
    const raw = h === null || h === undefined ? "" : String(h).trim();
    const label = raw === "" ? `Column ${idx + 1}` : raw;
    return { key: sanitizeKey(label, taken), label, type: "text" };
  });
}

// Map a raw array row to a { key: value } object using the column order.
export function rowToObject(columns: Column[], row: unknown[]): Record<string, string> {
  const obj: Record<string, string> = {};
  columns.forEach((c, i) => {
    const v = row[i];
    obj[c.key] = v === null || v === undefined ? "" : String(v);
  });
  return obj;
}

export type Validation = { ok: boolean; errors: string[]; warnings: string[] };

// Enforce "proper headers" before the user may proceed.
export function validateHeaders(headerRow: unknown[]): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!headerRow || headerRow.length === 0) {
    errors.push("No header row found. The first row must contain column names.");
    return { ok: false, errors, warnings };
  }

  const nonEmpty = headerRow.filter(
    (h) => h !== null && h !== undefined && String(h).trim() !== ""
  );
  if (nonEmpty.length === 0) {
    errors.push("The first row is empty. It must contain the column names.");
  }

  const blanks = headerRow.length - nonEmpty.length;
  if (blanks > 0) {
    warnings.push(`${blanks} column(s) have no name and will be auto-named "Column N".`);
  }

  const seen = new Map<string, number>();
  headerRow.forEach((h) => {
    const k = String(h ?? "").trim().toLowerCase();
    if (k) seen.set(k, (seen.get(k) || 0) + 1);
  });
  const dups = [...seen.entries()].filter(([, c]) => c > 1).map(([k]) => k);
  if (dups.length) {
    warnings.push(`Duplicate column name(s) will be made unique: ${dups.join(", ")}.`);
  }

  if (headerRow.length > 200) {
    warnings.push(`This sheet has ${headerRow.length} columns — that is a lot; double-check the header row is correct.`);
  }

  return { ok: errors.length === 0, errors, warnings };
}
