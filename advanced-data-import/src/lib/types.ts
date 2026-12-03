export type Column = { key: string; label: string; type: string };

export type RowStatus = null | "to_review" | "has_question" | "fixed";

export type DatasetRow = {
  id: string;
  dataset_id: string;
  row_index: number;
  data: Record<string, string>;
  status: RowStatus;
  updated_at: string;
  updated_by: string | null;
};

export type Dataset = {
  id: string;
  owner_id: string;
  name: string;
  source_type: string;
  source_ref: string | null;
  columns: Column[];
  row_count: number;
  created_at: string;
};

export type Permission = "owner" | "admin" | "edit" | "view";

export type FilterCondition = {
  column: string;
  op: "contains" | "starts_with" | "ends_with" | "eq" | "neq" | "blank" | "not_blank";
  value?: string;
  cs?: boolean; // case-sensitive match (default: ignore case)
};

export const STATUS_OPTIONS: { value: Exclude<RowStatus, null> | ""; label: string }[] = [
  { value: "", label: "—" },
  { value: "to_review", label: "To Review" },
  { value: "has_question", label: "Has Question" },
  { value: "fixed", label: "Fixed" },
];
