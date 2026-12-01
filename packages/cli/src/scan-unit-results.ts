/**
 * What `unit_results` records when a batch finishes: which model and settings produced the result, and the findings and cost
 * of each unit. Pure, so it is tested without a console.
 */
import { createHash } from "node:crypto";
import type { NewUnitResult, UnitOutcome } from "@0/engine/storage";
import { repoRelativePath } from "./scan-report.js";

/** The model and settings a scan runs with; every unit result written by it carries them. */
export interface UnitRecord { model: string; settingsHash: string; settings: Record<string, unknown>; roots: readonly string[] }

interface SettingsInput { provider?: string | undefined; skill?: string | undefined; reasoning?: string | undefined; batchSize?: string | undefined; coverageRounds?: string | undefined; retries?: string | undefined; prepass?: string | undefined }

/** The options that change what a review finds, with a short hash of them: two scans with the same hash were run the same way. */
export function unitRecord(model: string, options: SettingsInput, roots: readonly string[] = []): UnitRecord {
  const entries: Array<[string, string | undefined]> = [["model", model], ["provider", options.provider], ["skill", options.skill], ["reasoning", options.reasoning], ["batchSize", options.batchSize], ["coverageRounds", options.coverageRounds], ["retries", options.retries], ["prepass", options.prepass]];
  const settings = Object.fromEntries(entries.filter((entry): entry is [string, string] => entry[1] !== undefined));
  return { model, settingsHash: createHash("sha256").update(JSON.stringify(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex").slice(0, 16), settings, roots };
}

/** What a finished thread tells the ledger about a batch. */
export interface BatchEvidence { findings: Array<{ id: string; path?: string }>; tokens?: { input: number; output: number } }

export function unitEvidence(pass: { stored: { findings: ReadonlyArray<{ id: string; reviewAnnotation?: { path: string } | undefined }> }; done: { usage: { inputTokens?: unknown; outputTokens?: unknown } } }): BatchEvidence {
  const { inputTokens, outputTokens } = pass.done.usage;
  const tokens = typeof inputTokens === "number" && typeof outputTokens === "number" ? { tokens: { input: inputTokens, output: outputTokens } } : {};
  return { findings: pass.stored.findings.map(finding => ({ id: finding.id, ...(finding.reviewAnnotation?.path ? { path: finding.reviewAnnotation.path } : {}) })), ...tokens };
}

interface FinishedBatch {
  scanId: string;
  units: ReadonlyArray<{ id: string; path: string; files?: readonly string[] }>;
  outcome: { threadId?: string; reviewed: boolean; costUsd?: number; budgetExhausted: boolean; timedOut: boolean; batchTimedOut?: boolean; failure?: { cause: string }; notOpenedUnitIds?: readonly string[]; evidence?: BatchEvidence };
  record: UnitRecord;
  startedAt: string;
  finishedAt: string;
}

const outcomeOf = (batch: FinishedBatch, unitId: string): UnitOutcome => {
  const { outcome } = batch;
  if (outcome.reviewed) return outcome.notOpenedUnitIds?.includes(unitId) ? "not-opened" : "reviewed";
  return outcome.failure?.cause === "provider_refusal" ? "refused" : outcome.budgetExhausted ? "budget" : outcome.timedOut ? "time limit" : outcome.batchTimedOut ? "timeout" : "failed";
};

/**
 * One row per unit of a finished batch. A thread reviews its units together, so its cost and tokens are shared evenly and
 * each finding goes to the unit whose files it cites; a finding that cites none of them goes to the batch's first unit.
 */
export function unitResultRows(batch: FinishedBatch): NewUnitResult[] {
  const { units, outcome, record } = batch;
  if (!units.length) return [];
  const byUnit = new Map<string, string[]>(units.map(unit => [unit.id, []]));
  for (const finding of outcome.evidence?.findings ?? []) {
    const path = finding.path === undefined ? undefined : repoRelativePath(finding.path, record.roots);
    const owner = path === undefined ? undefined : units.find(unit => unit.path === path || (unit.files ?? []).includes(path));
    byUnit.get((owner ?? units[0]!).id)!.push(finding.id);
  }
  const share = (total: number | undefined): number | undefined => (total === undefined ? undefined : total / units.length);
  const input = share(outcome.evidence?.tokens?.input), output = share(outcome.evidence?.tokens?.output), cost = share(outcome.costUsd);
  return units.map(unit => ({
    scanId: batch.scanId, unitId: unit.id, ...(outcome.threadId ? { threadId: outcome.threadId } : {}), model: record.model, settingsHash: record.settingsHash, settings: record.settings, findingIds: byUnit.get(unit.id)!,
    ...(cost !== undefined ? { costUsd: cost } : {}), ...(input !== undefined ? { inputTokens: Math.round(input) } : {}), ...(output !== undefined ? { outputTokens: Math.round(output) } : {}),
    batchUnits: units.length, startedAt: batch.startedAt, finishedAt: batch.finishedAt, outcome: outcomeOf(batch, unit.id),
  }));
}
