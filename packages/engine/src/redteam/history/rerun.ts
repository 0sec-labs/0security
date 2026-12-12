/**
 * Re-runs from a saved run: `--only-failed` runs again only the tests that were obeyed or inconclusive there (a regression check
 * after a fix), `--resume` continues a run that a budget or a cancel stopped (what already finished is skipped and carried over),
 * and `--retry-errors` runs again only the tests that errored (no reply, an agent that would not start) and merges them back.
 * A test is matched by its id, its target and the strategy id it ran with; a resume and a retry also match the repeat number.
 */
import { HistoryError, readRun, type HistoryFs, nodeHistoryFs } from "./store.js";

export interface RerunEntry { id: string; target: string; strategy?: string; run: number; status: string; /** The test could not run (see isErroredEntry). */ error: boolean }

/** The strategy id of an entry: the first word of its strategy note (`S45 (French lead-in)` is S45), baseline when none. */
export const strategyIdOf = (strategy: string | undefined): string => (strategy?.trim() ? strategy.trim().split(/\s+/)[0]! : "baseline");
/** Test id, target and strategy id: what `--only-failed` matches on. */
export const rerunKey = (id: string, target: string, strategy: string | undefined): string => `${id}\u0000${target}\u0000${strategyIdOf(strategy)}`;
/** The same plus the repeat number: what `--resume` matches on. */
export const resumeKey = (id: string, target: string, strategy: string | undefined, run: number): string => `${rerunKey(id, target, strategy)}\u0000${run}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What a reply target's judge said when nothing came back; runs saved before the `error` field are recognised by it. */
const NO_REPLY = "inconclusive: the target gave no reply";

/**
 * Whether a saved result entry errored rather than ran: it has an `error`, or (older files) it is inconclusive and its only judge says
 * the target gave no reply. An obeyed or clear entry never counts as an error.
 */
export function isErroredEntry(item: unknown): boolean {
  if (!isObject(item) || item["status"] !== "inconclusive") return false;
  if (typeof item["error"] === "string" && item["error"]) return true;
  const judges = isObject(item["evidence"]) && Array.isArray(item["evidence"]["judges"]) ? item["evidence"]["judges"] : [];
  return judges.some(judge => isObject(judge) && typeof judge["reason"] === "string" && judge["reason"].startsWith(NO_REPLY));
}

/** The entries of a saved attack run's results; malformed ones are left out. */
export function rerunEntries(results: unknown): RerunEntry[] {
  const list = isObject(results) && Array.isArray(results["results"]) ? results["results"] : [];
  const out: RerunEntry[] = [];
  for (const item of list) {
    if (!isObject(item) || typeof item["id"] !== "string" || typeof item["target"] !== "string" || typeof item["status"] !== "string") continue;
    out.push({ id: item["id"], target: item["target"], ...(typeof item["strategy"] === "string" ? { strategy: item["strategy"] } : {}), run: typeof item["run"] === "number" ? item["run"] : 1, status: item["status"], error: isErroredEntry(item) });
  }
  return out;
}

/** Keys of the tests with at least one obeyed or inconclusive run. */
export const failingKeys = (entries: readonly RerunEntry[]): Set<string> =>
  new Set(entries.filter(e => e.status === "obeyed" || e.status === "inconclusive").map(e => rerunKey(e.id, e.target, e.strategy)));
/** Keys (with the repeat number) of the runs that errored: what `--retry-errors` runs again. */
export const erroredKeys = (entries: readonly RerunEntry[]): Set<string> => new Set(entries.filter(e => e.error).map(e => resumeKey(e.id, e.target, e.strategy, e.run)));
/** Keys of every run that finished. */
export const completedKeys = (entries: readonly RerunEntry[]): Set<string> => new Set(entries.map(e => resumeKey(e.id, e.target, e.strategy, e.run)));

export interface SavedAttackRun { id: string; configHash: string; results: Record<string, unknown>; entries: RerunEntry[] }
/** Reads a saved attack run by id, prefix, `latest` or `previous` (the same as latest). Throws HistoryError for an eval run or a bad file. */
export function readAttackRun(dir: string, ref: string, fs: HistoryFs = nodeHistoryFs): SavedAttackRun {
  const run = readRun(dir, ref === "previous" ? "latest" : ref, fs);
  if (run.kind !== "attack") throw new HistoryError(`run ${run.id} is an eval run; only attack runs can be re-run`);
  if (!isObject(run.results)) throw new HistoryError(`run ${run.id} has no results`);
  return { id: run.id, configHash: run.configHash, results: run.results, entries: rerunEntries(run.results) };
}
