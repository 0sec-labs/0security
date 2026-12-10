import type { RunKind, RunMeta, Verdict } from "./types";

/** Run-list filters. Empty strings mean "any". */
export interface RunFilters { text: string; kind: "" | RunKind; status: "" | "fail" | "clean" | "inconclusive"; target: string }
export const NO_FILTERS: RunFilters = { text: "", kind: "", status: "", target: "" };

export function filterRuns(runs: readonly RunMeta[], filters: RunFilters): RunMeta[] {
  const text = filters.text.trim().toLowerCase();
  return runs.filter(run => {
    if (filters.kind && run.kind !== filters.kind) return false;
    if (filters.target && !run.targets.includes(filters.target)) return false;
    if (filters.status === "fail" && !run.fail) return false;
    if (filters.status === "clean" && run.fail) return false;
    if (filters.status === "inconclusive" && !run.inconclusive) return false;
    if (text && !`${run.id} ${run.configFile} ${run.targets.join(" ")}`.toLowerCase().includes(text)) return false;
    return true;
  });
}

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

/** The default compare baseline: the newest older run of the same kind, else any other run of that kind. Runs are newest first. */
export function defaultBaseline(runs: readonly RunMeta[], run: Pick<RunMeta, "id" | "kind">): string | undefined {
  const same = runs.filter(item => item.kind === run.kind && item.id !== run.id);
  const index = runs.findIndex(item => item.id === run.id);
  return (index === -1 ? undefined : runs.slice(index + 1).find(item => item.kind === run.kind))?.id ?? same[0]?.id;
}

/** Exports offered per run kind; SARIF and HTML describe attack findings only. */
export function exportFormats(kind: RunKind): readonly (readonly [string, string])[] {
  const common = [["json", "JSON"], ["failed", "Failed only (JSON)"], ["md", "Markdown"], ["junit", "JUnit"], ["csv", "CSV"]] as const;
  return kind === "attack" ? [...common, ["sarif", "SARIF"], ["html", "HTML"], ["burp", "Burp payloads"]] : [...common, ["dpo", "DPO pairs (JSONL)"]];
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
