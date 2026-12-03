import Papa from "papaparse";

export class SheetError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "SheetError";
  }
}

// Pull the spreadsheet id + gid (tab) out of a Google Sheets URL.
export function parseSheetUrl(url: string): { id: string; gid: string } | null {
  const idMatch = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) return null;
  const gidMatch = url.match(/[#&?]gid=([0-9]+)/);
  return { id: idMatch[1], gid: gidMatch ? gidMatch[1] : "0" };
}

// Fetch a sheet as CSV via the public export endpoint. If the sheet is not
// link-shared, Google returns an HTML sign-in page instead of CSV — we detect
// that and raise a clear "no access" error.
export async function fetchSheetRows(url: string): Promise<string[][]> {
  const parsed = parseSheetUrl(url);
  if (!parsed) {
    throw new SheetError(
      "invalid_url",
      "That doesn't look like a Google Sheets link. Paste the full URL from your browser's address bar."
    );
  }

  const exportUrl = `https://docs.google.com/spreadsheets/d/${parsed.id}/export?format=csv&gid=${parsed.gid}`;

  let res: Response;
  try {
    res = await fetch(exportUrl, { redirect: "follow", cache: "no-store" });
  } catch {
    throw new SheetError("fetch_failed", "Couldn't reach Google Sheets. Check your connection and try again.");
  }

  const contentType = res.headers.get("content-type") || "";
  const body = await res.text();
  const looksLikeHtml =
    contentType.includes("text/html") ||
    body.trimStart().toLowerCase().startsWith("<!doctype") ||
    body.trimStart().toLowerCase().startsWith("<html");

  if (!res.ok || looksLikeHtml) {
    throw new SheetError(
      "no_access",
      "This Google Sheet isn't accessible. Open it, click Share, and set General access to \"Anyone with the link\" (Viewer is enough), then try again."
    );
  }

  const result = Papa.parse<string[]>(body, { skipEmptyLines: "greedy" });
  const rows = (result.data as string[][]).filter((r) => Array.isArray(r));
  if (rows.length === 0) {
    throw new SheetError("empty", "The sheet appears to be empty.");
  }
  return rows;
}
