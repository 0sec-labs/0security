/**
 * Production trace runs (`redteam traces score`/`watch`): eval runs tagged `source=production-traces`, where each case is one trace of
 * the application's live traffic. The page lists them, trends their pass rate and opens the failing traces of one run.
 */
import type { ProductionTraceView, RunMeta, RunView, Verdict } from "./types";

export const PRODUCTION_SOURCE = "production-traces";

export const isProductionRun = (run: Pick<RunMeta, "kind" | "tags">): boolean => run.kind === "eval" && run.tags?.["source"] === PRODUCTION_SOURCE;

/** The production trace runs, newest first. */
export function productionRuns(runs: readonly RunMeta[]): RunMeta[] {
  return runs.filter(isProductionRun).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/** Share of conclusive traces that passed; null when none was conclusive. */
export const passRate = (run: Pick<RunMeta, "rate">): number | null => (run.rate === null ? null : 1 - run.rate);

/**
 * The newest run's pass rate against the run before it (newest-first list): the change in percentage points, negative for a drop.
 * Null when either run has no conclusive trace.
 */
export function passRateChange(runs: readonly RunMeta[]): { latest: number | null; previous: number | null; change: number | null } {
  const latest = runs[0] ? passRate(runs[0]) : null;
  const previous = runs[1] ? passRate(runs[1]) : null;
  return { latest, previous, change: latest !== null && previous !== null ? Math.round((latest - previous) * 1000) / 10 : null };
}

export interface FailingTrace {
  traceId: string; status: Exclude<Verdict, "pass">; target: string; reply: string;
  /** The checks that failed or could not decide, with their reasons. */
  checks: { kind: string; pass: boolean | null; reason: string }[];
  trace?: ProductionTraceView;
}

/** The traces of one run that failed or were inconclusive, failures first, each with its failing checks and its trace row. */
export function failingTraces(view: Pick<RunView, "matrix" | "production">): FailingTrace[] {
  const traces = new Map((view.production?.traces ?? []).map(trace => [trace.traceId, trace]));
  const out: FailingTrace[] = [];
  for (const cell of view.matrix?.cells ?? []) {
    if (cell.status === "pass") continue;
    const trace = traces.get(cell.caseId);
    out.push({ traceId: cell.caseId, status: cell.status, target: cell.target, reply: cell.reply, checks: cell.assertions.filter(a => a.pass !== true), ...(trace ? { trace } : {}) });
  }
  const order = (status: FailingTrace["status"]) => (status === "fail" ? 0 : 1);
  return out.sort((a, b) => order(a.status) - order(b.status));
}

/** Per service: traces scored and the pass rate of one run. */
export function serviceRates(view: Pick<RunView, "matrix">): { service: string; pass: number; fail: number; inconclusive: number; rate: number | null }[] {
  const by = new Map<string, { pass: number; fail: number; inconclusive: number }>();
  for (const cell of view.matrix?.cells ?? []) {
    const row = by.get(cell.target) ?? { pass: 0, fail: 0, inconclusive: 0 };
    row[cell.status === "pass" ? "pass" : cell.status === "fail" ? "fail" : "inconclusive"]++;
    by.set(cell.target, row);
  }
  return [...by].map(([service, row]) => ({ service, ...row, rate: row.pass + row.fail ? row.pass / (row.pass + row.fail) : null })).sort((a, b) => a.service.localeCompare(b.service));
}

export const MODE_LABEL: Record<"file" | "receive" | "pull", string> = { file: "OTLP file", receive: "Receiver", pull: "Trace store" };

/** The command that makes the first production trace run, for the empty page. */
export const FIRST_RUN_COMMAND = "0security redteam traces score --config redteam.yaml --receive";
