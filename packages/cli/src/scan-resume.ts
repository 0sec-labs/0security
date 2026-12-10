import { isAdmittedSmolvmWorkbench } from "@0/engine";
/**
 * What a scan that ended before it reviewed everything tells the reader: what stopped it, how much is left and the exact
 * command that continues it. Pure, so the text can be tested without a console.
 */
import type { CoverageSummary } from "@0/engine/storage";
import { stopReasonText, stopStatusOf, type StopStatus } from "./scan-stop.js";

export interface StopFacts {
  /** The scan stopped at its spending limit. */
  budgetHit: boolean;
  budgetUsd: number;
  timedOut: boolean;
  timeoutSeconds: number;
  /** The reasons batches failed, first to last. */
  failures: readonly string[];
  /** What the run spent of `budgetUsd`, so the text never says the budget stopped a scan that left some of it unspent. */
  spentUsd?: number;
  /** Batches never run because the budget or ceiling the caller set is below what a batch needs. */
  tooSmall?: { batches: readonly number[]; capUsd: number; floorUsd: number };
  /** Batches (1-based) that stopped at their own spending ceiling while the pool had budget left. */
  ceilingBatches?: readonly number[];
  batchCeilingUsd?: number;
  /** How many batches of the scan are reviewed, of how many, over every run of the scan. */
  batches?: { reviewed: number; total: number };
  /** The batches this run reviewed, of those it was asked to run: set on a resume so run numbers are not read as scan numbers. */
  run?: { reviewed: number; total: number };
  interrupted?: boolean;
  /** What every run of the scan has spent together; `spentUsd` is only this command. */
  scanSpentUsd?: number | undefined;
  /** Every batch this run started failed: the scan failed, not merely stopped early. */
  failedAll?: boolean;
  signal?: string;
  timeoutExplicit?: boolean;
  /** This command continued an earlier scan (--resume): units pending with no reason of their own were left by an earlier run. */
  resumed?: boolean;
  /** The units still not reached, with the 1-based batch number the scan prints; the hint names the first of them. */
  unreached?: readonly UnreachedUnit[];
}

export interface UnreachedUnit { kind: string; path: string; startLine?: number; name?: string; files?: readonly string[]; /** 1-based, as the scan prints it. */ batch: number; reason?: string }

/** The most units the hint names; `--coverage` lists every one. */
export const UNREACHED_LISTED = 10;

export interface ResumeHint {
  command: string;
  /** The one status every output prints. */
  status: StopStatus | "partial";
  /** For example "16 of 57 entry points not reached". */
  left: string;
  /** For example "the $0.1 budget". */
  stoppedBy: string;
  /** The first sentence of `text`: progress, status, reason and what is left. The summary of the report carries it unchanged. */
  sentence: string;
  /** The stderr and report lines, ready to print. */
  text: string;
}

/** A shell word: left as it is when it needs no quoting, else in single quotes. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function attachedResumeArgs(options: {
  allowPartial?: boolean;
  reasoning?: string; coverageRounds?: string; hotspotFollowUp?: boolean; onlyFiles?: string; diff?: string; skill?: string; model?: string; provider?: string; batchCeiling?: string; workers?: string; serveLedger?: boolean;
  computer?: string; computersConfig?: string; engineUrl?: string; engineTokenEnv?: string; dbPath?: string; prepass?: string; scanner?: string[]; useEngineRules?: boolean; rules?: string[]; prepassTimeout?: string; repoIgnores?: boolean; context?: string[]; policy?: string[]; orgPolicy?: string[]; repoContext?: boolean; overview?: boolean; known?: string[]; onlyNew?: boolean;
}, pinned = false): string {
  if (!pinned && !options.computer && !options.engineUrl) return "";
  const entries = [
    ["--computer", options.computer], ["--computers-config", options.computersConfig],
    ["--engine-url", options.engineUrl], ["--engine-token-env", options.engineTokenEnv], ["--db-path", options.dbPath],
    ["--diff", options.diff], ["--skill", options.diff && options.skill === "pr-diff-review" ? options.skill : undefined], ["--only-files", options.onlyFiles], ["--reasoning", options.reasoning], ["--model", options.model], ["--provider", options.provider], ["--batch-ceiling", options.batchCeiling], ["--workers", options.workers],
    ["--coverage-rounds", options.hotspotFollowUp ? options.coverageRounds : undefined],
    ["--prepass", options.prepass === "off" ? "off" : undefined], ["--prepass-timeout", options.prepassTimeout],
  ];
  const files = [["--scanner", options.scanner], ["--rules", options.rules], ["--context", options.context], ["--policy", options.policy], ["--org-policy", options.orgPolicy], ["--known", options.known]] as const;
  for (const [flag, paths] of files) for (const path of paths ?? []) entries.push([flag, path]);
  return entries.flatMap(([flag, value]) => value ? [` ${flag} ${shellQuote(value)}`] : []).join("")
    + (options.serveLedger && !options.workers ? " --serve-ledger" : "")
    + (options.hotspotFollowUp ? " --hotspot-follow-up" : "")
    + (options.allowPartial ? " --allow-partial" : "")
    + (options.onlyNew ? " --only-new" : "")
    + (options.useEngineRules ? " --use-engine-rules" : "")
    + (options.repoIgnores ? " --repo-ignores" : "")
    + (options.repoContext ? " --repo-context" : "") + (options.overview === false ? " --no-overview" : "");
}

/** The command that continues scan `scanId` of `folder`. */
export function resumeCommand(folder: string, scanId: string, args = ""): string {
  const target = folder === "/workspace" && isAdmittedSmolvmWorkbench() ? "." : folder;
  return `0security scan ${shellQuote(target)} --resume ${shellQuote(scanId)}${args}`;
}

const usd = (value: number): string => `$${Number(value.toFixed(4))}`;

function stoppedBy(status: StopStatus, stop: StopFacts, summary: CoverageSummary): string {
  if (status === "failed" || status === "completed") {
    if (!stop.failures.length) {
      // The reasons of every unit left, entry points and groups of other files alike: a scan whose only gap is a group of
      // test files must say why, not fall through to a cause that never happened.
      const reasons = [...new Set([...Object.keys(summary.notReached), ...(stop.unreached ?? []).map(unit => unit.reason ?? "not started")])];
      if (reasons.length === 1 && reasons[0] === "not opened") return "files the model did not open";
      if (reasons.length) return reasons.join(", ");
      // Nothing recorded why: only a resume can blame an earlier run.
      return stop.resumed ? "an earlier run" : "units no batch reached";
    }
  }
  return stopReasonText(status, { budgetUsd: stop.budgetUsd, ...(stop.spentUsd !== undefined ? { spentUsd: stop.spentUsd } : {}), timeoutSeconds: stop.timeoutSeconds, ...(stop.timeoutExplicit !== undefined ? { timeoutExplicit: stop.timeoutExplicit } : {}), ...(stop.tooSmall ? { tooSmall: stop.tooSmall } : {}), ...(stop.ceilingBatches ? { ceilingBatches: stop.ceilingBatches } : {}), ...(stop.batchCeilingUsd !== undefined ? { batchCeilingUsd: stop.batchCeilingUsd } : {}), failures: stop.failures, ...(stop.signal ? { signal: stop.signal } : {}) });
}

/** How much is left: entry points first, then groups of other files. */
export function leftText(summary: CoverageSummary): string {
  const { entryPoints, otherGroups } = summary;
  const parts: string[] = [];
  if (entryPoints.pending) parts.push(`${entryPoints.pending} of ${entryPoints.total} entry point${entryPoints.total === 1 ? "" : "s"} not reached`);
  if (otherGroups.pending) parts.push(`${otherGroups.pending} of ${otherGroups.total} group${otherGroups.total === 1 ? "" : "s"} of other files not reached`);
  return parts.join("; ");
}

/** The batches of this run (by their 0-based index) whose units are all settled in the ledger, of all of them. */
export function runBatchTally(batches: ReadonlyArray<{ index: number }>, units: ReadonlyArray<{ batch: number; status: string }>): { reviewed: number; total: number } {
  const open = new Set(units.filter(unit => unit.status === "pending" || unit.status === "claimed").map(unit => unit.batch));
  const indexes = new Set(batches.map(batch => batch.index));
  return { reviewed: [...indexes].filter(index => !open.has(index)).length, total: indexes.size };
}

const unitLabel = (unit: UnreachedUnit): string => {
  if (unit.files?.length) return `${unit.files.slice(0, 3).join(", ")}${unit.files.length > 3 ? ` and ${unit.files.length - 3} more file${unit.files.length - 3 === 1 ? "" : "s"}` : ""}`;
  return `${unit.path}${unit.startLine !== undefined ? `:${unit.startLine}` : ""}${unit.name ? ` ${unit.name}` : ""}`;
};

/** The units left, by name: entry points first, at most UNREACHED_LISTED of them. Empty when none are known. */
export function unreachedLines(units: readonly UnreachedUnit[], summary: CoverageSummary, folder: string): string[] {
  if (!units.length) return [];
  const ordered = [...units].sort((a, b) => Number(a.kind === "other") - Number(b.kind === "other") || a.batch - b.batch || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const onlyOther = summary.entryPoints.pending === 0 && summary.otherGroups.pending > 0;
  const lines = [
    ...(onlyOther && summary.entryPoints.total ? [`All ${summary.entryPoints.total} entry point${summary.entryPoints.total === 1 ? " was" : "s were"} reviewed; only groups of other files (code no entry-point pattern matched, such as tests and scripts) are left.`] : []),
    "Not reached:",
    ...ordered.slice(0, UNREACHED_LISTED).map(unit => `  ${unitLabel(unit)} (${unit.kind === "other" ? "other files" : unit.kind}, batch ${unit.batch}${unit.reason ? `: ${unit.reason}` : ""})`),
  ];
  if (ordered.length > UNREACHED_LISTED) lines.push(`  ... and ${ordered.length - UNREACHED_LISTED} more; 0security scan ${shellQuote(folder)} --coverage lists every unit`);
  return lines;
}

/** The hint for a scan with units pending; undefined when the review is complete. */
export function resumeHint(folder: string, summary: CoverageSummary, stop: StopFacts, args = ""): ResumeHint | undefined {
  if (summary.complete) return undefined;
  const derived = stopStatusOf({ interrupted: stop.interrupted === true, budgetHit: stop.budgetHit, tooSmall: stop.tooSmall !== undefined, timedOut: stop.timedOut, ceilingBatches: stop.ceilingBatches ?? [], failures: stop.failures });
  // Units left with no cause of their own (files the model did not open), or a few failed batches among reviewed ones, are a partial result; "failed" is when every batch failed.
  const status = derived === "completed" || (derived === "failed" && !stop.failedAll) ? "partial" : derived;
  const left = leftText(summary);
  const by = stoppedBy(derived, stop, summary);
  // A ceiling stop would stop at the same ceiling again, so the next command lifts it.
  const raisedCeiling = status === "ceiling_stop" && stop.batchCeilingUsd !== undefined ? Number(Math.min(stop.budgetUsd, stop.batchCeilingUsd * 2).toFixed(4)) : undefined;
  const command = `${resumeCommand(folder, summary.scanId, args)}${raisedCeiling !== undefined ? ` --batch-ceiling ${raisedCeiling}` : ""}`;
  const refusedMore = summary.notReached["refused by the model provider"] ? "\nThe same model refuses these units again: resume with --model <provider/model>, or add --fallback-model <model> (or --rerun-refused with ZERO_LLM_FALLBACK) to re-run the refused batches on it." : "";
  const more = status === "budget_exhausted" ? "\nThe next command gets a budget of its own: --budget is per command, not for the whole scan, so the money left of this one is not carried over. Add --budget <usd> to set it." : status === "ceiling_stop" ? "\nThe command after it lifts the per-batch ceiling (--batch-ceiling <usd>)." : status === "timed_out" ? "\nAdd --timeout <seconds> to allow more time." : refusedMore;
  const remaining = stop.batches ? stop.batches.total - stop.batches.reviewed : 0;
  const thisRun = stop.run ? ` (this run: ${stop.run.reviewed} of ${stop.run.total})` : "";
  const progress = stop.batches ? `${stop.batches.reviewed} of ${stop.batches.total} batches reviewed${thisRun}${status === "timed_out" ? `, ${remaining} remaining` : ""}. ` : "";
  const sentence = `${progress}${status === "partial" ? `Stopped early, not everything was reached: ${by}` : `Stopped because of ${by}`}; ${left}.`;
  const named = unreachedLines(stop.unreached ?? [], summary, folder);
  return { command, status, left, stoppedBy: by, sentence, text: `${sentence}${more}${named.length ? `\n${named.join("\n")}` : ""}\nContinue with: ${command}  (reviews only the batches not yet reviewed; the ones already reviewed are not run or charged again; --budget is for that command alone${stop.scanSpentUsd !== undefined ? `, the scan has spent ${usd(stop.scanSpentUsd)} so far` : ""})` };
}
