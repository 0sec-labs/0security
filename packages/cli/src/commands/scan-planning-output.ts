import { buildInventory } from "@0/engine";
import { checkMatchers, inventoryOptions, matcherFlags, scanScope } from "../inventory-options.js";
import { planOutput } from "../plan-matchers.js";
import { coverageJson, coverageText, DEFAULT_BATCH_SIZE, moduleShardOf, ownersOfFile } from "../scan-batched.js";
import { parseMinCoverage } from "../scan-coverage-gate.js";
import { planScan } from "../scan-plan.js";
import type { ResolvedTier } from "../scan-tiers.js";
import { triageBudget, triageMin } from "../scan-triage.js";
import { UsageError } from "./output.js";
import type { ResolvedTarget, ScanDeps, ScanOptions } from "./scan.js";

/** `--plan`: list the inventory, the batches and a rough cost, and start nothing: no console, no model, no scanner, no database. */
export async function printPlan(resolved: ResolvedTarget, options: ScanOptions, deps: ScanDeps, tier?: Omit<ResolvedTier, "settings" | "file">): Promise<void> {
  const scope = await scanScope(resolved.folder, resolved.label, options, deps.diffFiles);
  checkMatchers(resolved.folder, options, deps.err);
  const inventory = buildInventory(resolved.folder, inventoryOptions(scope, matcherFlags(options)));
  const plan = planScan(inventory, { folder: resolved.label, shardOf: moduleShardOf(resolved.folder), ownersOf: ownersOfFile(options.codeowners), batchSize: Number(options.batchSize ?? DEFAULT_BATCH_SIZE), batchesMode: options.batches ?? "auto", budgetUsd: Number(options.budget), ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}), ...(options.triage !== undefined ? { triageBudgetUsd: triageBudget(options, Number(options.budget)), triageMin: triageMin(options) } : {}), ...(tier ? { tier } : {}), ...(options.minCoverage !== undefined ? { minCoverage: parseMinCoverage(options.minCoverage)! } : {}) });
  deps.out(planOutput(plan, inventory, options.format === "json"));
}

/** `--coverage`: print the ledger of a scan of this folder (the latest, or the id given) and start nothing. */
export async function printCoverage(resolved: ResolvedTarget, options: ScanOptions, deps: ScanDeps, openLedger: NonNullable<ScanDeps["openLedger"]>): Promise<void> {
  const ledger = openLedger(options.dbPath);
  try {
    const wanted = typeof options.coverage === "string" && options.coverage.trim() ? options.coverage.trim() : "latest";
    const scan = wanted === "latest" ? ledger.latestScan(resolved.folder) : ledger.getScan(wanted) ?? ledger.scanOfThread(wanted);
    if (!scan) throw new UsageError(wanted === "latest" ? `No batched scan of ${resolved.folder} is recorded. A scan is batched when the folder has more entry points than one thread takes; see --batches.` : `No scan or thread ${wanted} in the findings database. A scan id looks like scan-1a2b3c4d${ledger.recentScans(5).length ? ` (known: ${ledger.recentScans(5).map(known => known.id).join(", ")})` : ""}; a thread id of one of its batches also works.`);
    const units = ledger.units(scan.id);
    const extra = { rescan: ledger.rescanLink(scan.id), results: ledger.unitResults(scan.id) };
    const body = options.format === "json" ? `${JSON.stringify(coverageJson(scan, units, extra), null, 2)}\n` : `${coverageText(scan, units, extra)}\n`;
    if (options.output) deps.writeBytes(options.output, new TextEncoder().encode(body)); else deps.out(body);
  } finally { ledger.close(); }
}
