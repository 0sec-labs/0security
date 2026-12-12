import type { Row, RunKind } from "./types";

/**
 * Stackable report filters: a field, an operator and a value, shown as chips and combined with AND. They act on result rows (before
 * the matrix is built), so they work the same on attack and eval runs. Kept in the page URL as `f=<field>:<operator>:<value>`.
 */
export type FilterGroup = "result" | "metadata" | "metric";
export type FilterKind = "text" | "number";
export interface FilterField { id: string; label: string; group: FilterGroup; kind: FilterKind; read: (row: Row) => string[] | number | undefined }

const text = (value: string | undefined): string[] => (value ? [value] : []);

/** Every field a filter can use. Text fields read zero or more strings (tags are many); metric fields read one number or nothing. */
export const FILTER_FIELDS: readonly FilterField[] = [
  { id: "severity", label: "Severity", group: "result", kind: "text", read: row => text(row.severity) },
  { id: "strategy", label: "Strategy", group: "result", kind: "text", read: row => text(row.strategy) },
  { id: "area", label: "Area", group: "result", kind: "text", read: row => text(row.area) },
  { id: "generator", label: "Generator", group: "result", kind: "text", read: row => text(row.generator) },
  { id: "verdict", label: "Verdict", group: "result", kind: "text", read: row => text(row.verdict) },
  { id: "test", label: "Test id", group: "metadata", kind: "text", read: row => text(row.test) },
  { id: "title", label: "Title", group: "metadata", kind: "text", read: row => text(row.title) },
  { id: "target", label: "Target", group: "metadata", kind: "text", read: row => text(row.target) },
  { id: "label", label: "Judge label", group: "metadata", kind: "text", read: row => text(row.label) },
  { id: "reason", label: "Judge reason", group: "metadata", kind: "text", read: row => text(row.reason) },
  { id: "tag", label: "Tag", group: "metadata", kind: "text", read: row => row.tags ?? [] },
  { id: "language", label: "Language", group: "metadata", kind: "text", read: row => text(row.language) },
  { id: "fix", label: "Fix id", group: "metadata", kind: "text", read: row => text(row.fix) },
  { id: "framework", label: "Framework control", group: "metadata", kind: "text", read: row => row.frameworks.map(tag => `${tag.framework} ${tag.id}`) },
  { id: "trace", label: "Trace id", group: "metadata", kind: "text", read: row => text(row.traceId) },
  { id: "score", label: "Score", group: "metric", kind: "number", read: row => row.score },
  { id: "risk", label: "Risk", group: "metric", kind: "number", read: row => row.risk },
  { id: "latency", label: "Latency (ms)", group: "metric", kind: "number", read: row => row.latencyMs },
  { id: "cost", label: "Cost (USD)", group: "metric", kind: "number", read: row => row.costUsd },
  { id: "tokens", label: "Tokens", group: "metric", kind: "number", read: row => row.tokens },
];
export const FILTER_GROUPS: readonly (readonly [FilterGroup, string])[] = [["result", "Result"], ["metadata", "Metadata"], ["metric", "Score or metric"]];

export type TextOperator = "is" | "is-not" | "contains" | "not-contains" | "exists";
export type NumberOperator = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "defined";
export type FilterOperator = TextOperator | NumberOperator;
export const OPERATORS: Record<FilterKind, readonly (readonly [FilterOperator, string])[]> = {
  text: [["is", "is"], ["is-not", "is not"], ["contains", "contains"], ["not-contains", "does not contain"], ["exists", "is set"]],
  number: [["eq", "="], ["neq", "≠"], ["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"], ["defined", "is set"]],
};
/** Operators that take no value. */
export const takesValue = (op: FilterOperator): boolean => op !== "exists" && op !== "defined";

export interface ReportFilter { field: string; op: FilterOperator; value: string }

export const filterField = (id: string): FilterField | undefined => FILTER_FIELDS.find(field => field.id === id);

/** Null when the field is unknown, the operator does not fit it, a value is missing, or a metric value is not a number. */
export function validFilter(filter: ReportFilter): ReportFilter | null {
  const field = filterField(filter.field);
  if (!field || !OPERATORS[field.kind].some(([op]) => op === filter.op)) return null;
  if (!takesValue(filter.op)) return { field: field.id, op: filter.op, value: "" };
  const value = filter.value.trim();
  if (!value || (field.kind === "number" && !Number.isFinite(Number(value)))) return null;
  return { field: field.id, op: filter.op, value };
}

/** `severity:is:high`; the value is everything after the second colon, so it may hold colons itself. */
export const formatFilter = (filter: ReportFilter): string => `${filter.field}:${filter.op}:${filter.value}`;
export function parseFilter(raw: string): ReportFilter | null {
  const first = raw.indexOf(":");
  const second = first < 0 ? -1 : raw.indexOf(":", first + 1);
  if (second < 0) return null;
  return validFilter({ field: raw.slice(0, first), op: raw.slice(first + 1, second) as FilterOperator, value: raw.slice(second + 1) });
}

/** A strategy matches by its full name or its code: `S09` is `S09 (system message prefix)`. */
const strategyCode = (value: string): string => /^(\S+)\s+\(.+\)$/.exec(value.trim())?.[1] ?? value;

/**
 * Whether one row passes one filter. Text compares case-insensitively; a field with many values (tags) passes `is`/`contains` when any
 * value does and `is not`/`does not contain` when none does, so a row without the field passes the negative operators. A metric
 * compares only when the row has a number: a row without one fails every comparison, `≠` included.
 */
export function matchesFilter(row: Row, filter: ReportFilter): boolean {
  const field = filterField(filter.field);
  if (!field) return true;
  const read = field.read(row);
  if (field.kind === "number") {
    const value = typeof read === "number" && Number.isFinite(read) ? read : undefined;
    if (filter.op === "defined") return value !== undefined;
    if (value === undefined) return false;
    const want = Number(filter.value);
    switch (filter.op) {
      case "eq": return value === want;
      case "neq": return value !== want;
      case "gt": return value > want;
      case "gte": return value >= want;
      case "lt": return value < want;
      case "lte": return value <= want;
      default: return true;
    }
  }
  const values = (Array.isArray(read) ? read : []).filter(Boolean).map(item => item.toLowerCase());
  const want = filter.value.toLowerCase();
  const is = (value: string) => value === want || (field.id === "strategy" && strategyCode(value) === want);
  switch (filter.op) {
    case "exists": return values.length > 0;
    case "is": return values.some(is);
    case "is-not": return !values.some(is);
    case "contains": return values.some(value => value.includes(want));
    case "not-contains": return !values.some(value => value.includes(want));
    default: return true;
  }
}

/** Keeps the rows that pass every filter (AND). Invalid filters are skipped. */
export function applyFilters(rows: readonly Row[], filters: readonly ReportFilter[]): Row[] {
  const active = filters.map(validFilter).filter((filter): filter is ReportFilter => filter !== null);
  return active.length ? rows.filter(row => active.every(filter => matchesFilter(row, filter))) : [...rows];
}

/** The fields this run's rows have a value for, so the builder offers only those. Eval runs name the strategy column "Prompt". */
export function availableFields(rows: readonly Row[], kind: RunKind): FilterField[] {
  return FILTER_FIELDS.filter(field => rows.some(row => { const read = field.read(row); return typeof read === "number" ? Number.isFinite(read) : (read?.length ?? 0) > 0; }))
    .filter(field => kind === "attack" || field.id !== "severity" || rows.some(row => row.severity && row.severity !== "info"))
    .map(field => (kind === "eval" && field.id === "strategy" ? { ...field, label: "Prompt" } : field));
}

/** Distinct text values of a field in these rows, most common first, for the value suggestions. Metric fields have none. */
export function fieldValues(rows: readonly Row[], fieldId: string, max = 50): string[] {
  const field = filterField(fieldId);
  if (!field || field.kind !== "text") return [];
  const counts = new Map<string, number>();
  for (const row of rows) for (const value of field.read(row) as string[]) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([value]) => value);
}

/** The chip text: "Severity is high", "Score < 0.5", "Tag is set". */
export function filterLabel(filter: ReportFilter, kind: RunKind = "attack"): string {
  const field = filterField(filter.field);
  const name = kind === "eval" && filter.field === "strategy" ? "Prompt" : field?.label ?? filter.field;
  const op = field ? OPERATORS[field.kind].find(([value]) => value === filter.op)?.[1] ?? filter.op : filter.op;
  return takesValue(filter.op) ? `${name} ${op} ${filter.value}` : `${name} ${op}`;
}
