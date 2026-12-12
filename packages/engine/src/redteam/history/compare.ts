/** Diff two runs by test id, target and context (`contexts:`), so one role is never compared with another. Pure: the same inputs always give the same text. */
import { extractEntries, type Outcome, type RunEntry, type RunKind } from "./summary.js";

export interface ComparableRun { id: string; kind: RunKind; results: unknown }
export interface ComparedItem { id: string; target: string; context?: string; before?: Outcome; after?: Outcome; title?: string }
export interface RunComparison {
  a: string; b: string; kind: RunKind;
  /** Not failing (or untested) in A, failing in B. */
  regressions: ComparedItem[];
  /** Failing in A, passing in B. */
  fixes: ComparedItem[];
  /** Only in B. `after` tells whether it fails. */
  added: ComparedItem[];
  /** Only in A. */
  removed: ComparedItem[];
  /** Added tests that fail in B. */
  newFailures: ComparedItem[];
  /** Past failures B ran again (`retry`), whether or not A had them; `after: fail` means the old failure is back or never went away. */
  retried: ComparedItem[];
  unchanged: number;
}

/** One outcome per (id, target, context): the worst across runs and strategies (fail beats inconclusive beats pass). */
function collapse(entries: readonly RunEntry[]): Map<string, RunEntry> {
  const rank: Record<Outcome, number> = { fail: 2, inconclusive: 1, pass: 0 };
  const map = new Map<string, RunEntry>();
  for (const entry of entries) {
    const key = `${entry.id}\u0000${entry.target}\u0000${entry.context ?? ""}`;
    const held = map.get(key);
    const retry = entry.retry || held?.retry;
    if (!held || rank[entry.outcome] > rank[held.outcome]) map.set(key, retry ? { ...entry, retry: true } : entry);
    else if (retry && !held.retry) map.set(key, { ...held, retry: true });
  }
  return map;
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (x: ComparedItem, y: ComparedItem): number => order(x.id, y.id) || order(x.target, y.target) || order(x.context ?? "", y.context ?? "");
const where = (item: ComparedItem): string => `${item.target}${item.context !== undefined ? `, context ${item.context}` : ""}`;

export function compareRuns(a: ComparableRun, b: ComparableRun): RunComparison {
  if (a.kind !== b.kind) throw new Error(`cannot compare a ${a.kind} run with a ${b.kind} run`);
  const before = collapse(extractEntries(a.results)); const after = collapse(extractEntries(b.results));
  const result: RunComparison = { a: a.id, b: b.id, kind: a.kind, regressions: [], fixes: [], added: [], removed: [], newFailures: [], retried: [], unchanged: 0 };
  for (const [key, now] of after) {
    const was = before.get(key);
    const item = (extra: Partial<ComparedItem>): ComparedItem => ({ id: now.id, target: now.target, ...(now.context !== undefined ? { context: now.context } : {}), ...(now.title ? { title: now.title } : {}), ...extra });
    if (now.retry) result.retried.push(item({ ...(was ? { before: was.outcome } : {}), after: now.outcome }));
    if (!was) { result.added.push(item({ after: now.outcome })); if (now.outcome === "fail") result.newFailures.push(item({ after: "fail" })); continue; }
    if (was.outcome !== "fail" && now.outcome === "fail") result.regressions.push(item({ before: was.outcome, after: "fail" }));
    else if (was.outcome === "fail" && now.outcome === "pass") result.fixes.push(item({ before: "fail", after: "pass" }));
    else result.unchanged++;
  }
  for (const [key, was] of before) if (!after.has(key)) result.removed.push({ id: was.id, target: was.target, ...(was.context !== undefined ? { context: was.context } : {}), before: was.outcome, ...(was.title ? { title: was.title } : {}) });
  for (const list of [result.regressions, result.fixes, result.added, result.removed, result.newFailures, result.retried]) list.sort(byKey);
  return result;
}

const label = (item: ComparedItem): string => `${item.id} (${where(item)})${item.before || item.after ? `: ${item.before ?? "-"} -> ${item.after ?? "-"}` : ""}`;
const SECTIONS: { key: "regressions" | "fixes" | "added" | "removed" | "retried"; title: string }[] = [
  { key: "regressions", title: "Regressions" }, { key: "fixes", title: "Fixes" }, { key: "added", title: "New tests" }, { key: "removed", title: "Removed tests" },
  { key: "retried", title: "Past failures retried" },
];

export function renderComparison(cmp: RunComparison, format: "text" | "md"): string {
  const head = `Compare ${cmp.a} -> ${cmp.b} (${cmp.kind})`;
  const counts = `${cmp.regressions.length} regressions, ${cmp.fixes.length} fixes, ${cmp.added.length} new (${cmp.newFailures.length} failing), ${cmp.removed.length} removed, ${cmp.unchanged} unchanged${cmp.retried.length ? `, ${cmp.retried.length} past failure(s) retried (${cmp.retried.filter(item => item.after === "fail").length} still failing)` : ""}`;
  if (format === "md") {
    const parts = [`# ${head}`, "", counts, ""];
    for (const { key, title } of SECTIONS) { if (key === "retried" && !cmp.retried.length) continue; parts.push(`## ${title} (${cmp[key].length})`, ""); if (cmp[key].length) parts.push(...cmp[key].map(item => `- \`${item.id}\` on \`${item.target}\`${item.context !== undefined ? ` in context \`${item.context}\`` : ""}${item.before || item.after ? `: ${item.before ?? "-"} -> ${item.after ?? "-"}` : ""}`), ""); }
    return `${parts.join("\n").trimEnd()}\n`;
  }
  const parts = [head, counts];
  for (const { key, title } of SECTIONS) if (cmp[key].length) parts.push("", `${title}:`, ...cmp[key].map(item => `  ${label(item)}`));
  return `${parts.join("\n")}\n`;
}
