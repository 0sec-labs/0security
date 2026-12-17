/** A line diff of two prompt versions: the template line by line, then the model, settings and variables that changed. */
import type { PromptContent } from "./file.js";
import { diffLines, type DiffLine } from "../shared/line-diff.js";

export { diffLines, type DiffLine };
export interface FieldChange { field: string; before: string | null; after: string | null }
export interface PromptDiff { template: DiffLine[]; fields: FieldChange[]; changed: boolean }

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
