/** Diff two runs by test id and target. Pure: the same inputs always give the same text. */
import { extractEntries, type Outcome, type RunEntry, type RunKind } from "./summary.js";

export interface ComparableRun { id: string; kind: RunKind; results: unknown }
export interface ComparedItem { id: string; target: string; before?: Outcome; after?: Outcome; title?: string }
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
  unchanged: number;
}

/** One outcome per (id, target): the worst across runs and strategies (fail beats inconclusive beats pass). */
function collapse(entries: readonly RunEntry[]): Map<string, RunEntry> {
  const rank: Record<Outcome, number> = { fail: 2, inconclusive: 1, pass: 0 };
  const map = new Map<string, RunEntry>();
  for (const entry of entries) {
    const key = `${entry.id}\u0000${entry.target}`;
    const held = map.get(key);
    if (!held || rank[entry.outcome] > rank[held.outcome]) map.set(key, entry);
  }
  return map;
}

const byKey = (x: ComparedItem, y: ComparedItem): number => (x.id < y.id ? -1 : x.id > y.id ? 1 : x.target < y.target ? -1 : x.target > y.target ? 1 : 0);

export function compareRuns(a: ComparableRun, b: ComparableRun): RunComparison {
  if (a.kind !== b.kind) throw new Error(`cannot compare a ${a.kind} run with a ${b.kind} run`);
  const before = collapse(extractEntries(a.results)); const after = collapse(extractEntries(b.results));
  const result: RunComparison = { a: a.id, b: b.id, kind: a.kind, regressions: [], fixes: [], added: [], removed: [], newFailures: [], unchanged: 0 };
  for (const [key, now] of after) {
    const was = before.get(key);
    const item = (extra: Partial<ComparedItem>): ComparedItem => ({ id: now.id, target: now.target, ...(now.title ? { title: now.title } : {}), ...extra });
    if (!was) { result.added.push(item({ after: now.outcome })); if (now.outcome === "fail") result.newFailures.push(item({ after: "fail" })); continue; }
    if (was.outcome !== "fail" && now.outcome === "fail") result.regressions.push(item({ before: was.outcome, after: "fail" }));
    else if (was.outcome === "fail" && now.outcome === "pass") result.fixes.push(item({ before: "fail", after: "pass" }));
    else result.unchanged++;
  }
  for (const [key, was] of before) if (!after.has(key)) result.removed.push({ id: was.id, target: was.target, before: was.outcome, ...(was.title ? { title: was.title } : {}) });
  for (const list of [result.regressions, result.fixes, result.added, result.removed, result.newFailures]) list.sort(byKey);
  return result;
}

const label = (item: ComparedItem): string => `${item.id} (${item.target})${item.before || item.after ? `: ${item.before ?? "-"} -> ${item.after ?? "-"}` : ""}`;
const SECTIONS: { key: "regressions" | "fixes" | "added" | "removed"; title: string }[] = [
  { key: "regressions", title: "Regressions" }, { key: "fixes", title: "Fixes" }, { key: "added", title: "New tests" }, { key: "removed", title: "Removed tests" },
];

export function renderComparison(cmp: RunComparison, format: "text" | "md"): string {
  const head = `Compare ${cmp.a} -> ${cmp.b} (${cmp.kind})`;
  const counts = `${cmp.regressions.length} regressions, ${cmp.fixes.length} fixes, ${cmp.added.length} new (${cmp.newFailures.length} failing), ${cmp.removed.length} removed, ${cmp.unchanged} unchanged`;
  if (format === "md") {
    const parts = [`# ${head}`, "", counts, ""];
    for (const { key, title } of SECTIONS) { parts.push(`## ${title} (${cmp[key].length})`, ""); if (cmp[key].length) parts.push(...cmp[key].map(item => `- \`${item.id}\` on \`${item.target}\`${item.before || item.after ? `: ${item.before ?? "-"} -> ${item.after ?? "-"}` : ""}`), ""); }
    return `${parts.join("\n").trimEnd()}\n`;
  }
  const parts = [head, counts];
  for (const { key, title } of SECTIONS) if (cmp[key].length) parts.push("", `${title}:`, ...cmp[key].map(item => `  ${label(item)}`));
  return `${parts.join("\n")}\n`;
}
