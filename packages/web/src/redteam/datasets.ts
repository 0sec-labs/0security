/**
 * The dataset editor's model: the stored case shape (mirrors packages/engine/src/redteam/prompt-eval/dataset-store.ts), the form a
 * case is edited in, and checks the browser can make before the server does. Pure, so it is tested without a browser.
 * Case content is user text and may come from a run: render it as text only.
 */
import { displayTime } from "@/lib/display-time";
import type { Assertion } from "./setup/types";

export interface DatasetCase {
  vars: Record<string, string>;
  expected?: string;
  description?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  assert?: Assertion[];
}
export interface DatasetSummary { name: string; path: string; hash: string; cases: number; bytes: number; versions: number; problem?: string; usedBy: string[] }
export interface DatasetList { dir: string; configPath: string; configExists: boolean; datasets: DatasetSummary[] }
export interface DatasetDocument { name: string; path: string; hash: string; cases: DatasetCase[]; usedBy: string[] }
export interface DatasetVersion { hash: string; at: string; by?: string; note?: string; cases: number }
export interface DatasetHistory { name: string; current: string; versions: DatasetVersion[] }
export interface DiffLine { op: "same" | "add" | "remove"; text: string }
export interface DatasetDiff { before: { hash: string; label: string }; after: { hash: string; label: string }; lines: DiffLine[]; added: number; removed: number; changed: boolean }
export interface SaveAnswer { name: string; hash: string; changed: boolean; cases: number; created?: boolean }
export interface FromResultAnswer extends SaveAnswer { path: string; case: DatasetCase; notes: string[] }

export const DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** The variable the Context field edits; prompts and assertions read it as `{{context}}`. */
export const CONTEXT_VAR = "context";
export const IMPORT_FORMATS = ["csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml"] as const;
export const IMPORT_ACCEPT = IMPORT_FORMATS.map(ext => `.${ext}`).join(",");
export const EXPORT_FORMATS = [["jsonl", "JSONL (the stored file)"], ["csv", "CSV"], ["json", "JSON"]] as const;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

export const shortHash = (hash: string): string => hash.slice(0, 12);
/** The line a config case needs to run the dataset with `redteam evals`. */
export const configLine = (name: string, id = name): string => `- { id: ${id}, dataset: .redteam/datasets/${name}.jsonl }`;

export function nameProblem(name: string): string | undefined {
  if (!name) return "Enter a name.";
  return DATASET_NAME.test(name) ? undefined : "Use lower-case letters, digits, '-' and '_' (up to 64), starting with a letter or digit.";
}

/** A dataset name from a file name: `FAQ cases.csv` becomes `faq-cases`. */
export function nameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^.]*$/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 64);
  return DATASET_NAME.test(base) ? base : "imported";
}

/** The import format of a file name, or undefined when the dataset loader cannot read it. */
export function importFormatOf(fileName: string): (typeof IMPORT_FORMATS)[number] | undefined {
  const ext = /\.([a-z]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  return (IMPORT_FORMATS as readonly string[]).includes(ext ?? "") ? ext as (typeof IMPORT_FORMATS)[number] : undefined;
}

/** A case as the editor shows it: variables as rows, Context and Expected as their own fields, tags as one line. */
export interface CaseForm {
  vars: { name: string; value: string }[];
  context: string;
  expected: string;
  description: string;
  tags: string;
  assert: Assertion[];
  metadata: Record<string, string>;
}

export const emptyCaseForm = (varNames: readonly string[] = []): CaseForm => ({ vars: (varNames.length ? varNames : ["question"]).filter(name => name !== CONTEXT_VAR).map(name => ({ name, value: "" })), context: "", expected: "", description: "", tags: "", assert: [], metadata: {} });

export function caseToForm(item: DatasetCase): CaseForm {
  return {
    vars: Object.entries(item.vars).filter(([name]) => name !== CONTEXT_VAR).map(([name, value]) => ({ name, value })),
    context: item.vars[CONTEXT_VAR] ?? "",
    expected: item.expected ?? "",
    description: item.description ?? "",
    tags: (item.tags ?? []).join(", "),
    assert: item.assert ?? [],
    metadata: item.metadata ?? {},
  };
}

/** Drops fields an editor left undefined, so the server sees the assertion as written. */
const cleanAssertion = (assertion: Assertion): Assertion => Object.fromEntries(Object.entries(assertion).filter(([, value]) => value !== undefined && value !== "")) as Assertion;

export function formToCase(form: CaseForm): DatasetCase {
  const vars: Record<string, string> = {};
  for (const row of form.vars) { const name = row.name.trim(); if (name) vars[name] = row.value; }
  if (form.context.trim()) vars[CONTEXT_VAR] = form.context;
  const tags = [...new Set(form.tags.split(/[,;|]/).map(tag => tag.trim()).filter(Boolean))];
  const assert = form.assert.filter(a => a.type).map(cleanAssertion);
  return {
    vars,
    ...(form.expected !== "" ? { expected: form.expected } : {}),
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    ...(tags.length ? { tags } : {}),
    ...(Object.keys(form.metadata).length ? { metadata: form.metadata } : {}),
    ...(assert.length ? { assert } : {}),
  };
}

/** Problems with a case form, one line each; the server checks again with the dataset loader's rules. */
export function caseProblems(form: CaseForm): string[] {
  const out: string[] = [];
  const names = form.vars.map(row => row.name.trim()).filter(Boolean);
  const bad = names.find(name => !VAR_NAME.test(name) || FORBIDDEN.has(name));
  if (bad !== undefined) out.push(`"${bad.slice(0, 40)}" is not a variable name (letters, digits and '_').`);
  if (new Set(names).size !== names.length) out.push("Two variables have the same name.");
  if (names.includes(CONTEXT_VAR)) out.push("Use the Context field for the context variable.");
  if (form.vars.some(row => !row.name.trim() && row.value)) out.push("A variable has a value but no name.");
  if (!names.length && !form.context.trim() && form.expected === "") out.push("Add a variable or an expected answer.");
  if (form.assert.some(a => !a.type)) out.push("An assertion has no type.");
  return out;
}

/** A short label for a case: its description, else its first variable's value. */
export function caseLabel(item: DatasetCase, max = 80): string {
  const first = item.description || Object.values(item.vars).find(value => value.trim()) || item.expected || "(empty)";
  const line = first.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Variable names across the cases, in first-seen order (the context variable is shown on its own). */
export const varColumns = (cases: readonly DatasetCase[], max = 4): string[] => [...new Set(cases.flatMap(item => Object.keys(item.vars)))].filter(name => name !== CONTEXT_VAR).slice(0, max);

/** Indexes of the cases whose text contains the search, case-insensitive. */
export function filterCases(cases: readonly DatasetCase[], text: string): number[] {
  const needle = text.trim().toLowerCase();
  return cases.flatMap((item, index) => !needle || JSON.stringify(item).toLowerCase().includes(needle) ? [index] : []);
}

export const filterDatasetFiles = (datasets: readonly DatasetSummary[], text: string): DatasetSummary[] => {
  const needle = text.trim().toLowerCase();
  return datasets.filter(d => !needle || `${d.name}\n${d.usedBy.join("\n")}`.toLowerCase().includes(needle));
};

/** The list with one case replaced, added (index = length) or removed (next undefined). */
export function withCase(cases: readonly DatasetCase[], index: number, next: DatasetCase | undefined): DatasetCase[] {
  if (next === undefined) return cases.filter((_item, i) => i !== index);
  return index >= cases.length ? [...cases, next] : cases.map((item, i) => (i === index ? next : item));
}

/** "2 added, 1 removed" for a diff; a changed case shows as one of each. */
/**
 * The version picker of a dataset diff: the current file, then each saved version once, newest first. `previous` is the newest saved
 * version whose content differs from the current file (the default "before"); undefined when there is nothing else to compare with.
 */
export function compareOptions(history: Pick<DatasetHistory, "current" | "versions">): { options: { value: string; label: string }[]; previous: string | undefined } {
  const seen = new Set<string>([history.current]);
  const older = history.versions.filter(v => !seen.has(v.hash) && Boolean(seen.add(v.hash)));
  return { options: [{ value: "current", label: "current file" }, ...older.map(v => ({ value: v.hash, label: `${shortHash(v.hash)} · ${displayTime(v.at)}` }))], previous: older[0]?.hash };
}

export const diffSummary = (diff: Pick<DatasetDiff, "added" | "removed" | "changed">): string => diff.changed ? `${diff.added} added, ${diff.removed} removed` : "No difference";
