/**
 * `--rescan`: queue the units of an earlier scan again as a new, linked scan, and merge what the scans found.
 * The earlier scan is never changed. Its findings stay in the merged list, each marked with the scans that found it.
 */
import type { Finding, ScanReport } from "@0/engine/shared";
import type { LedgerScan, LedgerUnit } from "@0/engine/storage";
import { UsageError } from "./commands/output.js";
import { mergePasses, type MergedFinding } from "./scan-report.js";
import { checkSavedScanFindingLocations } from "./scan-finding-locations.js";
import { unitRecord } from "./scan-unit-results.js";

/** A finding of a merged rescan: the scans that found it, out of all the scans in the chain. */
export type ScanMergedFinding = MergedFinding;

interface RescanOptions { rescan?: string | undefined; rescanUnits?: string | undefined; resume?: string | undefined; batches?: string | undefined; diff?: string | undefined; passes: string; coverage?: string | boolean | undefined; plan?: boolean | undefined; proposeMatchers?: boolean | undefined }

/** The flag combinations a rescan refuses, before any work starts. */
export function validateRescan(options: RescanOptions, target: string | undefined, isGitTarget: RegExp): void {
  if (options.rescanUnits !== undefined && options.rescan === undefined) throw new UsageError("--rescan-units only applies to --rescan.");
  if (options.rescan === undefined) return;
  if (options.resume !== undefined) throw new UsageError("--rescan starts a new scan and --resume continues one; use one of them.");
  if (options.batches === "off") throw new UsageError("--rescan re-runs the units of a batched scan; drop --batches off.");
  if (options.diff) throw new UsageError("--rescan re-runs the units of an earlier scan; drop --diff.");
  if (options.coverage !== undefined || options.plan || options.proposeMatchers) throw new UsageError("--rescan starts a scan; drop --coverage, --plan and --propose-matchers.");
  if (Number(options.passes) > 1) throw new UsageError("--passes cannot be combined with --rescan; a rescan is the next pass.");
  if (isGitTarget.test((target ?? "").trim())) throw new UsageError("--rescan works on a folder on this machine, not a git URL.");
}

const globToRegExp = (glob: string): RegExp => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0001").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0001/g, "(?:.*/)?").replace(/\u0000/g, ".*")}$`);

/**
 * The units a rescan queues: all of them, or those whose id, path, `path:line`, or grouped file equals or globs one of the comma-separated
 * entries of `--rescan-units`. Throws when an entry matches nothing, so a typo does not silently rescan less.
 */
export function selectRescanUnits(units: readonly LedgerUnit[], spec: string | undefined): LedgerUnit[] {
  if (spec === undefined) return [...units];
  const entries = spec.split(",").map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) throw new UsageError("--rescan-units needs unit ids or a glob, separated by commas.");
  const chosen = new Set<string>();
  for (const entry of entries) {
    const matches = globToRegExp(entry);
    const hits = units.filter(unit => {
      const names = [unit.unitId, unit.path];
      if (unit.startLine) names.push(`${unit.path}:${unit.startLine}`);
      if (unit.kind === "other" && unit.files) names.push(...unit.files);
      return names.some(name => name === entry || matches.test(name));
    });
    if (!hits.length) throw new UsageError(`--rescan-units ${entry} matches no unit of the earlier scan. List its units with \`0security scan <folder> --coverage <scan>\`.`);
    for (const hit of hits) chosen.add(hit.unitId);
  }
  return units.filter(unit => chosen.has(unit.unitId));
}

interface ChainPort { getScan(id: string): LedgerScan | undefined; scanChain(scanId: string): LedgerScan[] }

/**
 * Mark each merged finding with the scans in `scans` that contributed it. A chain of one adds no rescan fields.
 * Shared by live `--rescan` merges and by `loadScanSnapshot` for `findings list`/`show`/`export --scan`.
 */
export function markRescanOrigins(
  scans: readonly LedgerScan[],
  perScan: readonly (readonly Finding[])[],
  roots: readonly string[],
  dedupe: boolean,
): ScanMergedFinding[] {
  if (scans.length <= 1) {
    return mergePasses(perScan, roots, { dedupe }).map(({ foundInPasses: _ignored, ...finding }) => finding);
  }
  const current = scans[scans.length - 1]!;
  const scanOf = new Map<string, string>();
  scans.forEach((scan, index) => { for (const finding of perScan[index] ?? []) scanOf.set(finding.id, scan.id); });
  return mergePasses(perScan, roots, { dedupe }).map(({ foundInPasses: _ignored, ...finding }): ScanMergedFinding => {
    const ids = new Set([finding.id, ...(finding.mergedFindingIds ?? [])].map(id => scanOf.get(id)));
    const foundInScans = scans.map(scan => scan.id).filter(id => ids.has(id));
    return { ...finding, foundInScans, scansTotal: scans.length, rescanStatus: foundInScans.every(id => id === current.id) ? "new" : "already-known" };
  });
}

/**
 * The findings of a scan and, for a rescan, of every scan it builds on, as one list. Each scan counts as one pass of
 * `mergePasses`: the same flaw found by two scans is one finding that says which scans found it. With no earlier scan this is
 * exactly the merge of a plain batched scan (its batches are not passes, so no scan list is added).
 */
export async function mergeScanFindings(input: {
  ledger: ChainPort;
  scan: LedgerScan;
  /** Reports of threads this run already holds, by thread id: used only when the thread cannot be read again. */
  known: ReadonlyMap<string, { stored: ScanReport }>;
  load(threadId: string): Promise<ScanReport>;
  roots: readonly string[];
  dedupe: boolean;
  err(text: string): void;
}): Promise<{ stored: ScanReport[]; merged: ScanMergedFinding[] }> {
  const chain = input.ledger.scanChain(input.scan.id);
  const scans = chain.length ? chain : [input.scan];
  const current = scans[scans.length - 1]!;
  const inputs: Array<{ scan: LedgerScan; reports: ScanReport[] }> = [];
  for (const scan of scans) {
    const loaded: ScanReport[] = [];
    for (const id of scan.threadIds) {
      // Read the store again, as `findings export --scan` does: a report a pass took when it ended can miss what its thread stored
      // after that (a batch retried on another thread, a helper that finished late). The pass's own copy is only a fallback.
      const held = input.known.get(id);
      try { loaded.push(await input.load(id)); }
      catch (error) { if (held) { loaded.push(held.stored); continue; } input.err(`could not read the findings of thread ${id} from ${scan.id === current.id ? "an earlier run" : `scan ${scan.id}`}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    inputs.push({ scan, reports: loaded });
  }
  const reports = checkSavedScanFindingLocations(inputs);
  const stored = reports.at(-1) ?? [];
  // A scan that is not a rescan keeps one pass per thread. Flattening those threads would stop same-titled findings with no location from merging.
  if (scans.length <= 1) {
    return { stored, merged: mergePasses(stored.map(report => report.findings), input.roots, { dedupe: input.dedupe }).map(({ foundInPasses: _ignored, ...finding }) => finding) };
  }
  const perScan = reports.map(group => group.flatMap(report => report.findings));
  return { stored, merged: markRescanOrigins(scans, perScan, input.roots, input.dedupe) };
}

/** The `--rescan` members of the batched-scan plan: nothing when the flag is absent. */
export function rescanPlan(options: RescanOptions & Parameters<typeof unitRecord>[1], model: string): { rescan?: string; rescanUnits?: string; rescanRecord?: { model: string; settingsHash: string } } {
  if (options.rescan === undefined) return {};
  return { rescan: options.rescan, ...(options.rescanUnits !== undefined ? { rescanUnits: options.rescanUnits } : {}), rescanRecord: { model, settingsHash: unitRecord(model, options).settingsHash } };
}
