/** A line diff of two prompt versions: the template line by line, then the model, settings and variables that changed. */
import type { PromptContent } from "./file.js";

export type DiffLine = { op: "same" | "add" | "remove"; text: string };
export interface FieldChange { field: string; before: string | null; after: string | null }
export interface PromptDiff { template: DiffLine[]; fields: FieldChange[]; changed: boolean }

const MAX_LINES = 4000;

/** Longest-common-subsequence line diff. Inputs beyond MAX_LINES lines are compared as whole blocks. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n"); const b = after.split("\n");
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return before === after ? a.map(text => ({ op: "same" as const, text })) : [...a.map(text => ({ op: "remove" as const, text })), ...b.map(text => ({ op: "add" as const, text }))];
  }
  const rows = a.length + 1; const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1]! + 1 : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
  }
  const out: DiffLine[] = []; let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ op: "same", text: a[i]! }); i++; j++; }
    else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) out.push({ op: "remove", text: a[i++]! });
    else out.push({ op: "add", text: b[j++]! });
  }
  while (i < a.length) out.push({ op: "remove", text: a[i++]! });
  while (j < b.length) out.push({ op: "add", text: b[j++]! });
  return out;
}

const show = (value: unknown): string | null => (value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value));

export function diffPrompts(before: PromptContent, after: PromptContent): PromptDiff {
  const template = diffLines(before.template, after.template);
  const fields: FieldChange[] = [];
  const compare = (field: string, x: unknown, y: unknown) => { const p = show(x); const q = show(y); if (p !== q) fields.push({ field, before: p, after: q }); };
  compare("model", before.model, after.model);
  compare("variables", before.variables.join(", ") || undefined, after.variables.join(", ") || undefined);
  const keys = [...new Set([...Object.keys(before.settings ?? {}), ...Object.keys(after.settings ?? {})])].sort();
  for (const key of keys) compare(`settings.${key}`, before.settings?.[key], after.settings?.[key]);
  return { template, fields, changed: fields.length > 0 || template.some(line => line.op !== "same") };
}

/** A unified-style text rendering: `-` and `+` lines, unchanged lines with two spaces, then the field changes. */
export function renderPromptDiff(diff: PromptDiff, labels: { before: string; after: string }): string {
  if (!diff.changed) return `No difference between ${labels.before} and ${labels.after}.\n`;
  const lines = [`--- ${labels.before}`, `+++ ${labels.after}`];
  for (const line of diff.template) lines.push(`${line.op === "add" ? "+" : line.op === "remove" ? "-" : " "} ${line.text}`);
  for (const change of diff.fields) lines.push(`${change.field}: ${change.before ?? "(none)"} -> ${change.after ?? "(none)"}`);
  return `${lines.join("\n")}\n`;
}
