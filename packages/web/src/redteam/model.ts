import { displayTime } from "@/lib/display-time";
import { isProductionRun } from "./production";
import type { Change, Comparison, Matrix, RunKind, RunMeta, Verdict } from "./types";

/** Run-list filters. Empty strings mean "any". */
/** `team`: "" is every team, SHARED_TEAM is runs no team owns, else a team name. */
export interface RunFilters { text: string; kind: "" | RunKind; status: "" | "fail" | "clean" | "inconclusive"; target: string; team: string }
export const NO_FILTERS: RunFilters = { text: "", kind: "", status: "", target: "", team: "" };
/** The team filter's value for runs no team owns (a team name never starts with "-"). */
export const SHARED_TEAM = "-shared";

export function filterRuns(runs: readonly RunMeta[], filters: RunFilters): RunMeta[] {
  const text = filters.text.trim().toLowerCase();
  return runs.filter(run => {
    if (filters.kind && run.kind !== filters.kind) return false;
    if (filters.target && !run.targets.includes(filters.target)) return false;
    if (filters.team && (filters.team === SHARED_TEAM ? run.team !== undefined : run.team !== filters.team)) return false;
    if (filters.status === "fail" && !run.fail) return false;
    if (filters.status === "clean" && run.fail) return false;
    if (filters.status === "inconclusive" && !run.inconclusive) return false;
    if (text && !`${run.id} ${run.configFile} ${run.targets.join(" ")} ${run.description ?? ""} ${tagText(run.tags)}`.toLowerCase().includes(text)) return false;
    return true;
  });
}

/** Every team that owns any run, sorted, for the team filter. Empty when no run has a team (teams off). */
export const runTeams = (runs: readonly RunMeta[]): string[] => [...new Set(runs.flatMap(run => (run.team ? [run.team] : [])))].sort((a, b) => a.localeCompare(b));

/** Every target named by any run, sorted, for the target filter. */
export const runTargets = (runs: readonly RunMeta[]): string[] => [...new Set(runs.flatMap(run => run.targets))].sort((a, b) => a.localeCompare(b));

export interface TrendPoint { id: string; createdAt: string; time: number; rate: number; fail: number; pass: number }
export interface TrendSeries { kind: RunKind; points: TrendPoint[] }

/**
 * Failure rate over time, one series per run kind (attack hit rate and eval fail rate measure different things, so they are
 * never joined into one line). Oldest first; runs with no conclusive test or an unreadable date are left out.
 */
export function trendSeries(runs: readonly RunMeta[]): TrendSeries[] {
  const series: TrendSeries[] = [];
  for (const kind of ["attack", "eval"] as const) {
    const points = runs
      .filter(run => run.kind === kind && run.rate !== null && Number.isFinite(Date.parse(run.createdAt)))
      .map(run => ({ id: run.id, createdAt: run.createdAt, time: Date.parse(run.createdAt), rate: Math.min(1, Math.max(0, run.rate!)), fail: run.fail, pass: run.pass }))
      .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
    if (points.length) series.push({ kind, points });
  }
  return series;
}

export const percent = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);

/** The headline rate as the old page phrased it: attack runs report how often the agent obeyed, eval runs how often cases passed. */
export function rateText(run: Pick<RunMeta, "kind" | "rate">): string {
  if (run.rate === null) return "No conclusive tests";
  return run.kind === "eval" ? `Pass rate ${percent(1 - run.rate)}` : `Hit rate ${percent(run.rate)}`;
}

export const SERIES_LABEL: Record<RunKind, string> = { attack: "Attack hit rate", eval: "Eval fail rate" };

/** The verdict word a run kind uses: attacks are obeyed or clear, evals fail or pass. */
export function verdictLabel(verdict: Verdict | "absent", kind: RunKind): string {
  if (verdict === "absent") return "absent";
  if (kind === "attack") return verdict === "fail" ? "obeyed" : verdict === "pass" ? "clear" : "inconclusive";
  return verdict;
}

/**
 * The default compare baseline: the newest older run of the same kind, else any other run of that kind. Runs are newest first.
 * Production trace runs pair only with production trace runs, and eval runs only with eval runs.
 */
export function defaultBaseline(runs: readonly RunMeta[], run: Pick<RunMeta, "id" | "kind" | "tags">): string | undefined {
  const like = (item: RunMeta) => item.kind === run.kind && isProductionRun(item) === isProductionRun(run);
  const same = runs.filter(item => like(item) && item.id !== run.id);
  const index = runs.findIndex(item => item.id === run.id);
  return (index === -1 ? undefined : runs.slice(index + 1).find(like))?.id ?? same[0]?.id;
}

/**
 * The compare view's sections, as `redteam history compare` names them: new failing tests are "new failures", not regressions, and the
 * remaining new tests are listed apart. Servers before `newFailures` counted new failing tests in `regressions` (and not in `added`).
 */
export function compareSections(data: Pick<Comparison, "added"> & { newFailures?: Change[] }): { newFailures: Change[]; otherAdded: Change[] } {
  return { newFailures: data.newFailures ?? data.added.filter(change => change.to === "fail"), otherAdded: data.added.filter(change => change.to !== "fail") };
}

/**
 * DPO pairs an eval run's export would hold, as the engine's renderDpo counts them (report/exports.ts): per prompt and case, each
 * distinct failing reply that differs from the first passing reply. Zero means the `dpo` export would be an empty file.
 */
export function dpoPairCount(matrix: Pick<Matrix, "cells"> | undefined): number {
  const groups = new Map<string, { status: Verdict; reply: string }[]>();
  for (const cell of matrix?.cells ?? []) {
    const key = `${cell.promptId}\u0000${cell.caseId}`;
    groups.set(key, [...(groups.get(key) ?? []), { status: cell.status, reply: cell.reply }]);
  }
  let pairs = 0;
  for (const cells of groups.values()) {
    const chosen = cells.find(cell => cell.status === "pass" && cell.reply.trim());
    if (!chosen) continue;
    const seen = new Set<string>();
    for (const cell of cells) {
      if (cell.status !== "fail" || !cell.reply.trim() || cell.reply === chosen.reply || seen.has(cell.reply)) continue;
      seen.add(cell.reply); pairs++;
    }
  }
  return pairs;
}

/** Why an export would come out empty, so the menu can say so instead of downloading nothing; undefined when it has content. */
export function exportUnavailable(format: string, run: { kind: RunKind; matrix?: Pick<Matrix, "cells"> | undefined }): string | undefined {
  if (format === "dpo" && run.kind === "eval" && dpoPairCount(run.matrix) === 0) return "No pairs: a pair needs a passing and a failing reply to the same prompt and case.";
  return undefined;
}

/** "1/3 passed · 67% failed" for the run list: the counts, then the failure rate (inconclusive cases excluded) said as such. */
export function runOutcome(run: Pick<RunMeta, "pass" | "fail" | "total" | "rate">): { passed: string; failed: string } {
  return { passed: `${run.pass}/${run.total} passed`, failed: `${run.fail} failed${run.fail > 0 && run.rate != null ? ` (${percent(run.rate)} fail rate)` : ""}` };
}

/** Exports offered per run kind; SARIF and HTML describe attack findings only. `config` only when the run kept a config snapshot. */
export function exportFormats(kind: RunKind, options: { hasConfig?: boolean } = {}): readonly (readonly [string, string])[] {
  // "reviews" is the triage (status, verdict override, 0-1 score, comments) per result as CSV.
  const common = [["json", "JSON"], ["failed", "Failed only (JSON)"], ["md", "Markdown"], ["junit", "JUnit"], ["csv", "CSV"], ["reviews", "Reviews (CSV)"]] as const;
  // A human-labelling sheet: prompt, reply and an empty label column per result.
  const tail = [["labels", "Labelling sheet (CSV)"], ["labels-yaml", "Labelling sheet (YAML)"], ...(options.hasConfig ? [["config", "Config (YAML)"] as const] : [])] as const;
  return kind === "attack" ? [...common, ["sarif", "SARIF"], ["html", "HTML"], ["burp", "Burp payloads"], ...tail] : [...common, ["dpo", "DPO pairs (JSONL)"], ...tail];
}

/** Appends `config` (when set) to an API path or page link, so a non-default config follows every request and link. */
export function withConfig(path: string, config: string | null | undefined, extra: Record<string, string | undefined> = {}): string {
  const [base, query = ""] = path.split("?", 2) as [string, string?];
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  if (config) params.set("config", config);
  const text = params.toString();
  return text ? `${base}?${text}` : base;
}

export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

/**
 * The share link of the page at `href`: the same run and view, on the console's public origin when the server names one
 * (server mode `--public-url`), else on the address in the browser. The fragment is dropped. Opening it needs the same sign-in.
 */
export function shareLink(href: string, origin?: string): string {
  let url = new URL(href);
  if (origin) {
    try { const at = new URL(origin); if (at.protocol === "https:" || at.protocol === "http:") url = new URL(`${url.pathname}${url.search}`, at.origin); } catch { /* keep the browser's address */ }
  }
  url.hash = "";
  return url.href;
}

/** What a run is, for badges and subtitles: a red team (attack) run, a production trace run or an evaluation. */
export function runKindLabel(run: Pick<RunMeta, "kind" | "tags">): "Red team" | "Production traces" | "Evaluation" {
  return run.kind === "attack" ? "Red team" : isProductionRun(run) ? "Production traces" : "Evaluation";
}

/** "Attack run · Dec 9, 14:02 · 3 failed" for pickers; production trace runs read "Production traces · …". */
export function runLabel(run: Pick<RunMeta, "kind" | "createdAt" | "fail" | "id" | "tags">): string {
  return `${run.kind === "attack" ? "Attack run" : isProductionRun(run) ? "Production traces" : "Eval run"} · ${displayTime(run.createdAt)} · ${run.fail ? `${run.fail} failed` : "none failed"} (${run.id.slice(-8)})`;
}

export interface RunSearchEntry { id: string; href: string; label: string; meta: string; keywords: string[] }
/** Saved runs as command palette rows (Cmd+K): label, a meta line and the words a search can match (id, kind, targets, config file). */
export function runSearchEntries(runs: readonly RunMeta[], config?: string): RunSearchEntry[] {
  return runs.map(run => ({
    id: run.id, href: withConfig(`${run.kind === "attack" ? "/redteam/runs" : "/evals/runs"}/${encodeURIComponent(run.id)}`, config, run.kind === "attack" ? { workspace: "security" } : undefined),
    label: `${run.kind === "attack" ? "Attack run" : isProductionRun(run) ? "Production traces" : "Eval run"} · ${displayTime(run.createdAt)}`,
    meta: [`${run.fail} failed of ${run.total}`, run.targets.join(", "), run.configFile].filter(Boolean).join(" · "),
    keywords: [run.id, run.kind, run.kind === "eval" ? "eval evaluation" : "attack red team redteam", ...run.targets, run.configFile].filter(Boolean),
  }));
}

/** Mirrors the engine's tag rules (redteam/history/labels.ts). */
export const TAG_KEY = /^[A-Za-z0-9_.:/-]{1,64}$/;
export const MAX_TAGS = 32;
export const DESCRIPTION_MAX = 500;

/** `a=1 b=2` for search and one-line display. */
export const tagText = (tags: Record<string, string> | undefined): string => Object.entries(tags ?? {}).map(([key, value]) => `${key}=${value}`).join(" ");

/** The tag box of the Rename dialog: one `key=value` per line. Blank lines are skipped. */
export function parseTagLines(text: string): { tags: Record<string, string> } | { error: string } {
  const tags: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("=");
    const key = at < 0 ? line : line.slice(0, at).trim();
    if (at < 0) return { error: `"${line.slice(0, 40)}" must look like key=value.` };
    if (!TAG_KEY.test(key)) return { error: `The tag key "${key.slice(0, 40)}" may only use letters, digits and _ . : / - (at most 64).` };
    tags[key] = line.slice(at + 1).trim();
  }
  if (Object.keys(tags).length > MAX_TAGS) return { error: `A run takes at most ${MAX_TAGS} tags.` };
  return { tags };
}

/** The server's cap on one imported run file (engine MAX_RUN_BYTES). */
export const IMPORT_MAX_BYTES = 8 * 1024 * 1024;
const IMPORT_SOURCES = { run: "an exported run", "attack-results": "a red team results file", "eval-results": "an evals results file", external: "a results export of another eval tool" } as const;
export type ImportSource = keyof typeof IMPORT_SOURCES;
/** The toast after an import: what happened and what kind of file it was. */
export function importNotice(run: { replaced: boolean; source: ImportSource }): { title: string; description: string } {
  return { title: run.replaced ? "Run replaced" : "Run imported", description: `From ${IMPORT_SOURCES[run.source] ?? "a run file"}.` };
}
/** A problem with the chosen file found before it is sent, or undefined. */
export const importFileProblem = (file: { size: number }): string | undefined => (file.size > IMPORT_MAX_BYTES ? "Choose a run file under 8 MB." : undefined);
