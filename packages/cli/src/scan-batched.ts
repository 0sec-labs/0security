/**
 * The planning side of a batched scan: decide whether a folder is split, make or find its coverage ledger, and print a ledger.
 * The thread running stays in `commands/scan.ts`; the orchestration is in `scan-batches.ts`.
 */
import { buildInventory, inventorySummaryText, javaModuleResolver, planBatches, type Batch, type Inventory, type InventoryUnit } from "@0/engine";
import { inventoryOptions, type MatcherFlags } from "./inventory-options.js";
import { coverageSentence, isDirectorySnapshotKey, LedgerCoordinator, summarizeCoverage, type CoverageLedger, type LedgerScan, type LedgerUnit, type RescanLink, type UnitResult } from "@0/engine/storage";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { codeownersResolver } from "./commands/fix-codeowners.js";
import { UsageError } from "./commands/output.js";
import { unitFromLedger } from "./scan-batches.js";
import { fitsPinnedInferenceSource, MAX_PINNED_SINGLE_FILE_BYTES, MAX_PINNED_SOURCE_FILES, pinnedCommitFileSizes, pinnedSourceByteLimit, type ReviewSource } from "./scan-pinned-source.js";
import { selectRescanUnits } from "./scan-rescan.js";

export const DEFAULT_BATCH_SIZE = 8;
/** `--batches auto` splits a folder with more source files than this even when few entry points are found. */
export const AUTO_BATCH_FILES = 150;

/**
 * Puts each unit in the build module (Maven or Gradle) that holds it, so a batch never mixes two modules. Folders without
 * build files, and files outside every module, share one shard and are planned as before.
 */
export function moduleShardOf(folder: string): (unit: InventoryUnit) => string | undefined {
  const moduleOf = javaModuleResolver(folder);
  return unit => moduleOf(unit.path, unit.kind === "other")?.root;
}

/** Only the operator-named file is read. Ownership groups never suppress files or grant execution authority. */
export function ownersOfFile(path?: string): ((unit: InventoryUnit) => string[]) | undefined {
  if (path === undefined) return undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("not a bounded regular file");
    const resolve = codeownersResolver(readFileSync(path, "utf8"));
    return unit => [...new Set((unit.files ?? [unit.path]).flatMap(file => resolve(file)))].sort();
  } catch { throw new UsageError("--codeowners must name a readable regular file of at most 1 MB."); }
}

export interface BatchedSetup {
  ledger: CoverageLedger;
  scan: LedgerScan;
  /** What this run reviews: all units of a new scan, the pending units of a resumed one. */
  batches: Batch[];
  inventory: Inventory;
  summaryText: string;
  resumed: boolean;
  /** The earlier scan this one rescans. */
  rescanOf?: string;
}

export interface PlanInput {
  folder: string;
  codeowners?: string;
  label: string;
  mode: string;
  batchSize: number;
  resume?: string;
  force?: boolean;
  /** `--rescan`: queue the units of this earlier scan (an id, or latest) again as a new scan; `rescanUnits` narrows which. */
  rescan?: string;
  rescanUnits?: string;
  /** The model and settings hash of this run, recorded on the link to the earlier scan. */
  rescanRecord?: { model: string; settingsHash: string };
  budgetUsd: number;
  passes: number;
  /** The scan has a reason to stay one thread (another skill, policies). */
  singleThread: boolean;
  pinnedSource?: boolean;
  pinnedBase?: string;
  pinnedManifestPaths?: readonly string[];
  pinnedManifestSizes?: ReadonlyMap<string, number>;
  pinnedDeletedPaths?: readonly string[];
  worktreeSource?: ReviewSource;
  pinnedSettingsKey?: string;
  scope?: readonly string[];
  /** The operator's matcher flags (--matchers, --repo-matchers): the inventory is built with them. */
  matchers?: MatcherFlags;
  dbPath?: string;
  openLedger: (dbPath?: string) => CoverageLedger;
  gitHead: (folder: string) => Promise<string | undefined>;
  recoverAttached?: (setup: Pick<BatchedSetup, "ledger" | "scan">) => Promise<void>;
  err: (text: string) => void;
}

const short = (head: string | undefined): string => (head ? head.slice(0, 7) : "no git commit");

/**
 * Skills that are a review method for source code. A batch thread can follow any of them for its own units, so choosing
 * one never costs the batches or the coverage report. Any other skill (a policy check, a migration, an installed
 * skill) is not written for a slice of the entry points and keeps one thread unless `--batches on` is typed.
 */
export const BATCHABLE_SKILLS: ReadonlySet<string> = new Set(["scan", "seedless-depth-review"]);
export const keepsOneThread = (skill: string): boolean => !BATCHABLE_SKILLS.has(skill);

/** What a report says when the skill kept one thread on a folder that `--batches auto` would have split; undefined when nothing was lost. */
export function unbatchedNote(input: { folder: string; skill: string; batchSize: number; scope?: readonly string[]; matchers?: MatcherFlags }): string | undefined {
  const inventory = buildInventory(input.folder, inventoryOptions(input.scope, input.matchers));
  if (!shouldBatch(inventory, input.batchSize) || !inventory.units.length) return undefined;
  return `--skill ${input.skill} runs as one thread, so this folder (${inventorySummaryText(inventory.summary)}) was not reviewed in batches and the report has no batch coverage statement. Add --batches on to review it in batches with this skill.`;
}

/** Whether `auto` splits this folder: more entry points than one thread takes, or a large tree. */
export function shouldBatch(inventory: Inventory, batchSize: number): boolean {
  return inventory.summary.entryPoints > batchSize || inventory.summary.sourceFiles > AUTO_BATCH_FILES;
}

function worktreeBatchFits(source: ReviewSource): (units: readonly InventoryUnit[]) => boolean {
  const captured = new Map(source.files.map(file => [file.path, file]));
  return units => {
    const paths = new Set(units.flatMap(unit => unit.files ?? [unit.path]));
    const files = [...paths].flatMap(path => captured.get(path) ?? []);
    return files.length === paths.size && fitsPinnedInferenceSource(files);
  };
}

export function committedBatchFits(sizes: ReadonlyMap<string, number>): (units: readonly InventoryUnit[]) => boolean {
  return units => {
    const paths = new Set(units.flatMap(unit => unit.files ?? [unit.path]));
    return paths.size <= MAX_PINNED_SOURCE_FILES
      && [...paths].reduce((sum, path) => sum + (sizes.get(path) ?? Infinity), 0) <= pinnedSourceByteLimit(paths.size);
  };
}

async function batchFits(input: PlanInput, head: string | undefined, units: readonly InventoryUnit[]) {
  if (input.worktreeSource) return worktreeBatchFits(input.worktreeSource);
  if (input.pinnedManifestSizes) return committedBatchFits(input.pinnedManifestSizes);
  if (!input.pinnedSource || input.pinnedManifestPaths || !head) return;
  const paths = new Set(units.flatMap(unit => unit.files ?? [unit.path]));
  if (!paths.size) return;
  const sizes = await pinnedCommitFileSizes(input.folder, head, paths).catch(() => undefined);
  // Preserve the existing admission path when the commit cannot supply individually bounded files.
  if (!sizes || sizes.size !== paths.size || [...sizes.values()].some(size => size > MAX_PINNED_SINGLE_FILE_BYTES)) return;
  return committedBatchFits(sizes);
}

function partitionPinnedItems<T>(items: readonly T[], fits: (items: readonly T[]) => boolean): T[][] {
  const partitions: T[][] = [];
  let group: T[] = [];
  for (const item of items) {
    if (!fits([...group, item])) {
      if (!fits([item])) throw new UsageError("A source review unit exceeds the Pi request limits. Use a narrower --only-files selection.");
      partitions.push(group);
      group = [];
    }
    group.push(item);
  }
  if (group.length) partitions.push(group);
  return partitions;
}

/** Keep entry points intact and partition oversized ordinary-file groups before assigning owners or modules. */
export function fitPinnedInventory(inventory: Inventory, fits: (units: readonly InventoryUnit[]) => boolean): Inventory {
  const units = inventory.units.flatMap(unit => {
    if (unit.kind !== "other" || !unit.files?.length || fits([unit])) return [unit];
    return partitionPinnedItems(unit.files, files => fits([{ ...unit, files: [...files] }])).map((files, index) => ({
      ...unit, files,
      id: createHash("sha256").update(JSON.stringify([unit.id, files])).digest("hex").slice(0, 16),
      name: `${files.length} file${files.length === 1 ? "" : "s"} (snapshot part ${index + 1})`,
    }));
  });
  const otherUnits = units.length - inventory.summary.entryPoints;
  return { units, summary: { ...inventory.summary, otherUnits,
    byKind: { ...inventory.summary.byKind, ...(otherUnits ? { other: otherUnits } : {}) } } };
}

/** Split at review-unit boundaries while retaining the plan's priority, module and owner ordering. */
export function splitPinnedBatches(batches: Batch[], fits?: (units: readonly InventoryUnit[]) => boolean): Batch[] {
  if (!fits) return batches;
  const result: Batch[] = [];
  for (const batch of batches) {
    for (const units of partitionPinnedItems(batch.units, fits)) {
      result.push({ ...batch, index: result.length, units });
    }
  }
  return result;
}

export const STANDALONE_PI_REVIEW_KEY = "standalone-pi-review-v1";
export function isStandalonePiReviewKey(key?: string): boolean {
  return key === STANDALONE_PI_REVIEW_KEY || isDirectorySnapshotKey(key);
}

export function addDeletedReviewUnits(inventory: Inventory, paths: readonly string[]): void {
  const directories = new Map(inventory.summary.directories.map(dir => [dir.path, dir]));
  for (const path of paths) {
    const id = createHash("sha256").update(JSON.stringify(["base-side", path])).digest("hex").slice(0, 16);
    const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
    inventory.units.push({ id, kind: "other", path: directory, files: [path] });
    const topLevel = directory.split("/")[0]!;
    const previous = directories.get(topLevel);
    directories.set(topLevel, { path: topLevel, files: (previous?.files ?? 0) + 1, entryPoints: previous?.entryPoints ?? 0 });
  }
  inventory.summary.directories = [...directories.values()].sort((a, b) => b.files - a.files || a.path.localeCompare(b.path)).slice(0, 20);
  inventory.summary.sourceFiles += paths.length;
  inventory.summary.otherUnits += paths.length;
  inventory.summary.byKind.other = inventory.summary.otherUnits;
}

/** The plan for a batched scan, or undefined when the scan runs as one thread as before. Throws UsageError on a bad resume. */
export async function planBatchedScan(input: PlanInput): Promise<BatchedSetup | undefined> {
  const ownersOf = ownersOfFile(input.codeowners);
  const resuming = input.resume !== undefined;
  if (input.rescan !== undefined) return planRescan(input, ownersOf);
  if (!resuming && (input.mode === "off" || (input.mode === "auto" && (input.passes > 1 || input.singleThread)))) return undefined;
  const deletedPaths = input.pinnedSource ? input.pinnedDeletedPaths ?? [] : [];
  const deleted = new Set(deletedPaths);
  const headScope = deleted.size ? input.scope?.filter(path => !deleted.has(path)) : input.scope;
  const discovered = buildInventory(input.folder, inventoryOptions(headScope, input.matchers));
  if (deleted.size) addDeletedReviewUnits(discovered, deletedPaths);
  if (input.pinnedSource && input.pinnedManifestPaths) {
    const planned = new Set(discovered.units.flatMap(unit => unit.files ?? [unit.path]));
    const expected = input.scope ?? input.pinnedManifestPaths;
    if (planned.size !== expected.length || expected.some(path => !planned.has(path) || !input.pinnedManifestPaths!.includes(path))) {
      throw new UsageError("The selected batches do not match the pinned source snapshot.");
    }
  }
  const head = await input.gitHead(input.folder);
  const fits = !resuming || input.worktreeSource ? await batchFits(input, head, discovered.units) : undefined;
  const inventory = fits ? fitPinnedInventory(discovered, fits) : discovered;
  const summaryText = inventorySummaryText(inventory.summary);

  if (resuming) {
    const ledger = input.openLedger(input.dbPath);
    try {
      const wanted = input.resume!.trim();
      const scan = wanted === "latest" || wanted === "" ? ledger.latestScan(input.folder) : ledger.getScan(wanted) ?? ledger.scanOfThread(wanted);
      if (!scan) throw new UsageError(wanted === "latest" || wanted === "" ? `No batched scan of ${input.folder} to resume. Run \`0security scan\` on it first.` : `No scan or thread ${wanted} in the findings database. A scan id looks like scan-1a2b3c4d${ledger.recentScans(5).length ? ` (known: ${ledger.recentScans(5).map(known => known.id).join(", ")})` : ""}; a thread id of one of its batches also works. List what a folder has with \`0security scan <folder> --coverage\`.`);
      if (scan.folder !== input.folder) throw new UsageError(`Scan ${scan.id} was of ${scan.folder}, not ${input.folder}.`);
      if (isStandalonePiReviewKey(scan.attachedSelectionKey)) {
        const coordinator = new LedgerCoordinator(ledger);
        for (const lease of ledger.activeLeases(scan.id)) coordinator.reconcilePinnedSource(lease.leaseId);
        if (ledger.activeLeases(scan.id).length) throw new UsageError(`Scan ${scan.id} still has an unresolved usage receipt. Resume would replay a paid request.`);
        throw new UsageError(`Scan ${scan.id} was a standalone Pi review. Use findings export --scan ${scan.id} to read its saved report.`);
      }
      if (input.scope && scan.executionMode !== "pinned-source") throw new UsageError("--resume continues the units of an earlier scan; drop --diff and --only-files.");
      if (scan.executionMode === "pinned-source" && (scan.attachedSelectionKey !== input.pinnedSettingsKey || scan.gitBase !== input.pinnedBase || !input.pinnedSource)) {
        throw new UsageError(scan.gitHead ? "Resume requires the original committed-source review settings."
          : "Resume requires the original directory snapshot and review settings. Use --rescan to review changed files.");
      }
      if ((scan.gitHead ?? undefined) !== head) {
        if (scan.executionMode === "pinned-source") {
          throw new UsageError(`Resume requires the original pinned git HEAD (${short(scan.gitHead)}, now ${short(head)}). Start a new scan or use --rescan --force to review the current revision.`);
        }
        if (!input.force) throw new UsageError(`The git HEAD of ${input.folder} changed since scan ${scan.id} began (${short(scan.gitHead)}, now ${short(head)}), so its unit ids may not match the code. Run a new scan, or pass --force to continue anyway.`);
        input.err(`warning: continuing scan ${scan.id} although the git HEAD changed (${short(scan.gitHead)}, now ${short(head)}); some units may no longer match the code`);
      }
      const coordinator = new LedgerCoordinator(ledger);
      for (const lease of ledger.activeLeases(scan.id)) {
        if (lease.pinnedRunId) coordinator.reconcilePinnedSource(lease.leaseId);
      }
      await input.recoverAttached?.({ ledger, scan });
      // A coordinator that held ordinary leases on this scan is superseded: drop its leases and return its claimed units to pending,
      // so a later lease expiry cannot revert units this run reviews.
      ledger.releaseClaims(scan.id);
      const pending = ledger.units(scan.id, "pending");
      const batches = pendingBatches(pending, { shardOf: moduleShardOf(input.folder), ...(ownersOf ? { ownersOf } : {}) });
      const fits = input.worktreeSource && worktreeBatchFits(input.worktreeSource);
      if (fits && !batches.every(batch => fits(batch.units))) {
        throw new UsageError("A saved worktree batch exceeds the Pi request limits. Start a new scan to replan it.");
      }
      let resumeSummary = summaryText;
      if (scan.executionMode === "pinned-source") {
        const saved = ledger.units(scan.id);
        const byKind: Inventory["summary"]["byKind"] = {};
        for (const row of saved) {
          const { kind } = unitFromLedger(row);
          byKind[kind] = (byKind[kind] ?? 0) + 1;
        }
        const otherUnits = byKind.other ?? 0;
        resumeSummary = inventorySummaryText({ ...inventory.summary, byKind, otherUnits, entryPoints: saved.length - otherUnits });
      }
      return { ledger, scan: ledger.getScan(scan.id) ?? scan, inventory, summaryText: resumeSummary, resumed: true, batches };
    } catch (error) { ledger.close(); throw error; }
  }

  if (input.mode === "auto" && !shouldBatch(inventory, input.batchSize) && (!fits || fits(inventory.units))) return undefined;
  if (!inventory.units.length) return undefined;
  if (input.pinnedSource && input.scope) {
    const plannedFiles = new Set(inventory.units.flatMap(unit => unit.files ?? [unit.path]));
    if (input.scope.some(file => !plannedFiles.has(file))) throw new UsageError("The pinned scan could not plan every file in the selected scope.");
  }
  const planned = planBatches(inventory.units, input.batchSize, { shardOf: moduleShardOf(input.folder), ...(ownersOf ? { ownersOf } : {}) });
  const batches = splitPinnedBatches(planned, fits);
  const batchOf = new Map<string, number>();
  for (const batch of batches) for (const unit of batch.units) batchOf.set(unit.id, batch.index);
  const ledger = input.openLedger(input.dbPath);
  try {
    const scan = ledger.createScan({ folder: input.folder, label: input.label, ...(head ? { gitHead: head } : {}), batchSize: input.batchSize, budgetUsd: input.budgetUsd, ...(input.pinnedSource && (input.worktreeSource || (head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) ? { executionMode: "pinned-source" as const, attachedSelectionKey: input.pinnedSettingsKey, ...(input.pinnedBase ? { gitBase: input.pinnedBase } : {}) } : {}) }, inventory.units.map(unit => ({ ...unit, batch: batchOf.get(unit.id) ?? 0 })));
    return { ledger, scan, inventory, summaryText, resumed: false, batches };
  } catch (error) { ledger.close(); throw error; }
}

/**
 * The batches a resume runs: the pending units grouped by the batch of the scan they were planned in, each keeping that
 * batch's own number. Batch 18 is batch 18 in every run, so the log, the report and the count of batches left agree; the
 * units are not planned again into new batches that would be numbered from 1 and drift from the scan's count.
 */
export function pendingBatches(pending: readonly LedgerUnit[], options: Parameters<typeof planBatches>[2] = {}): Batch[] {
  const groups = new Map<number, LedgerUnit[]>();
  for (const unit of pending) groups.set(unit.batch, [...(groups.get(unit.batch) ?? []), unit]);
  return [...groups.keys()].sort((a, b) => a - b).map(index => {
    const units = groups.get(index)!.map(unitFromLedger);
    // A batch never mixes shards, so one plan of its units says which module and owners it belongs to.
    const planned = planBatches(units, Math.max(1, units.length), options);
    const meta = planned.length === 1 ? planned[0]! : undefined;
    return { index, units, ...(meta?.module ? { module: meta.module } : {}), ...(meta?.owners ? { owners: meta.owners } : {}) };
  });
}

/** The earlier scan a resume or rescan names: an id, a thread id, or latest. Throws UsageError when there is none or it is of another folder. */
function earlierScan(ledger: CoverageLedger, input: PlanInput, wanted: string, verb: string): LedgerScan {
  const scan = wanted === "latest" || wanted === "" ? ledger.latestScan(input.folder) : ledger.getScan(wanted) ?? ledger.scanOfThread(wanted);
  if (!scan) throw new UsageError(wanted === "latest" || wanted === "" ? `No batched scan of ${input.folder} to ${verb}. Run \`0security scan\` on it first.` : `No scan or thread ${wanted} in the findings database. A scan id looks like scan-1a2b3c4d${ledger.recentScans(5).length ? ` (known: ${ledger.recentScans(5).map(known => known.id).join(", ")})` : ""}.`);
  if (scan.folder !== input.folder) throw new UsageError(`Scan ${scan.id} was of ${scan.folder}, not ${input.folder}.`);
  return scan;
}

/** A rescan: a new scan, linked to the earlier one, holding all of its units or the selected ones. The earlier scan is not changed. */
async function planRescan(input: PlanInput, ownersOf: ReturnType<typeof ownersOfFile>): Promise<BatchedSetup> {
  const inventory = buildInventory(input.folder, inventoryOptions(input.scope, input.matchers));
  const head = await input.gitHead(input.folder);
  const ledger = input.openLedger(input.dbPath);
  try {
    const previous = earlierScan(ledger, input, input.rescan!.trim(), "rescan");
    if ((previous.gitHead ?? undefined) !== head) {
      if (!input.force) throw new UsageError(`The git HEAD of ${input.folder} changed since scan ${previous.id} began (${short(previous.gitHead)}, now ${short(head)}), so its unit ids may not match the code. Run a new scan, or pass --force to rescan anyway.`);
      input.err(`warning: rescanning scan ${previous.id} although the git HEAD changed (${short(previous.gitHead)}, now ${short(head)}); some units may no longer match the code`);
    }
    const all = ledger.units(previous.id);
    const chosen = selectRescanUnits(all, input.rescanUnits);
    const units = chosen.map(unitFromLedger);
    const available = new Set(input.worktreeSource
      ? input.worktreeSource.files.map(file => file.path)
      : inventory.units.flatMap(unit => unit.files ?? [unit.path]));
    const pinned = input.pinnedSource && (input.worktreeSource || (head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)))
      && units.every(unit => (unit.files ?? [unit.path]).every(path => available.has(path)));
    const fits = pinned ? await batchFits(input, head, units) : undefined;
    const planned = planBatches(units, input.batchSize, { shardOf: moduleShardOf(input.folder), ...(ownersOf ? { ownersOf } : {}) });
    const batches = splitPinnedBatches(planned, fits);
    const batchOf = new Map<string, number>();
    for (const batch of batches) for (const unit of batch.units) batchOf.set(unit.id, batch.index);
    const scan = ledger.createScan({ folder: input.folder, label: input.label, ...(head ? { gitHead: head } : {}), batchSize: input.batchSize, budgetUsd: input.budgetUsd,
      ...(pinned ? { executionMode: "pinned-source" as const, attachedSelectionKey: input.pinnedSettingsKey } : {}),
    }, units.map(unit => ({ ...unit, batch: batchOf.get(unit.id) ?? 0 })));
    ledger.linkRescan({ scanId: scan.id, previousScanId: previous.id, ...(chosen.length < all.length ? { unitIds: chosen.map(unit => unit.unitId) } : {}), model: input.rescanRecord?.model ?? "provider default", settingsHash: input.rescanRecord?.settingsHash ?? "" });
    return { ledger, scan, inventory, summaryText: `${chosen.length} of ${all.length} units of scan ${previous.id}`, resumed: false, rescanOf: previous.id, batches };
  } catch (error) { ledger.close(); throw error; }
}

const where = (unit: LedgerUnit): string => (unit.startLine ? `${unit.path}:${unit.startLine}` : unit.path);

/** What a ledger holds beyond the unit rows: the scan this one rescans and the append-only result log. */
export interface CoverageExtra { rescan?: RescanLink | undefined; results?: readonly UnitResult[] }

const resultLine = (result: UnitResult): string => {
  const failure = result.failureCause ? `, ${result.failureCause}${result.error ? `: ${result.error}` : ""}` : result.error ? `, ${result.error}` : "";
  return `  ${result.unitId} attempt ${result.attempt}: ${result.outcome}${failure}, model ${result.model}, settings ${result.settingsHash}, ${result.findingIds.length} finding${result.findingIds.length === 1 ? "" : "s"}${result.costUsd !== undefined ? `, $${result.costUsd.toFixed(4)}` : ""}`;
};

/** The ledger of one scan as text, one line per unit that is not reviewed first. */
export function coverageText(scan: LedgerScan, units: readonly LedgerUnit[], extra: CoverageExtra = {}): string {
  const summary = summarizeCoverage(scan.id, units);
  const order = { pending: 0, claimed: 0, skipped: 1, failed: 1, reviewed: 2 } as const;
  const rows = [...units].sort((a, b) => order[a.status] - order[b.status] || a.batch - b.batch || (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.startLine ?? 0) - (b.startLine ?? 0)));
  return [
    `Scan ${scan.id} of ${scan.folder} (${scan.gitHead ? `git ${short(scan.gitHead)}` : "not a git work tree"}), started ${scan.createdAt}, spent $${scan.spentUsd.toFixed(4)} of $${scan.budgetUsd}${scan.status ? `, last run ${scan.status}` : ""}`,
    `${coverageSentence(summary)}${summary.complete ? "" : " (resume with `0security scan <folder> --resume " + scan.id + "`)"}`,
    ...(extra.rescan ? [`Rescan of ${extra.rescan.previousScanId} (${extra.rescan.unitIds ? `${extra.rescan.unitIds.length} selected units` : "all units"}), model ${extra.rescan.model}, settings ${extra.rescan.settingsHash}`] : []),
    ...(extra.results?.length ? ["Results:", ...extra.results.map(resultLine)] : []),
    "",
    ...rows.map(unit => `${unit.status.padEnd(8)} ${unit.kind.padEnd(15)} ${where(unit)}${unit.name ? ` ${unit.name}` : ""}${unit.files ? ` [${unit.files.length} files]` : ""}  batch ${unit.batch + 1}${unit.reason ? `  (${unit.reason})` : ""}`),
  ].join("\n");
}

/**
 * The ledger of one scan as JSON. `units[].batch` is the 1-based batch number every log line, the report and the text ledger
 * print ("batch 44 of 61"); the ledger stores it 0-based.
 */
export function coverageJson(scan: LedgerScan, units: readonly LedgerUnit[], extra: CoverageExtra = {}): Record<string, unknown> {
  const summary = summarizeCoverage(scan.id, units);
  return { schemaVersion: 1, scan, statement: coverageSentence(summary), complete: summary.complete, entryPoints: summary.entryPoints, otherGroups: summary.otherGroups, byKind: summary.byKind, notReached: summary.notReached, units: units.map(unit => ({ ...unit, batch: unit.batch + 1 })), ...(extra.rescan ? { rescan: extra.rescan } : {}), ...(extra.results ? { unitResults: extra.results } : {}) };
}
