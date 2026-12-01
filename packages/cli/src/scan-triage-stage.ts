/**
 * The triage stage as `0 scan` runs it: the console-backed model call, and the step between the batch plan and the batches.
 * The scoring, the rules and the ordering are in `scan-triage.ts`.
 */
import type { PrePassLeads } from "@0/engine/shared";
import type { ConsoleClient } from "./console-client.js";
import { threadRefusal } from "./scan-failure.js";
import { asJson, finishedThread, type Json } from "./commands/thread-output.js";
import type { BatchedSetup } from "./scan-batched.js";
import { orderBatches, recordSkips, triageBudget, triageMin, triageSummary, triageUnits, type TriageModel, type TriageOptions } from "./scan-triage.js";

/** The longest one triage call may take. */
const CALL_TIMEOUT_MS = 120_000;

interface StageDeps { err(text: string): void; sleep(ms: number): Promise<void> }
type Wait = (client: ConsoleClient, deps: Pick<StageDeps, "sleep">, id: string, deadline: number, windowed?: boolean) => Promise<{ snapshot: Json; timedOut: boolean }>;

/** The model for triage: `--triage <model>`, else ZERO_TRIAGE_MODEL, else whatever the scan would use (`scanModel`). */
export function triageModelChoice(options: TriageOptions & { provider?: string | undefined }, scanModel: { model?: string }, scanLabel: string, env: NodeJS.ProcessEnv = process.env): { runtime: { model?: string; providerId?: string }; label: string } {
  const chosen = typeof options.triage === "string" ? options.triage.trim() : env["ZERO_TRIAGE_MODEL"]?.trim();
  if (chosen) return { runtime: { model: chosen, ...(options.provider ? { providerId: options.provider } : {}) }, label: chosen };
  return { runtime: { ...scanModel, ...(options.provider ? { providerId: options.provider } : {}) }, label: scanLabel };
}

/** One triage call as a short thread on the console. The thread is deleted afterwards; its reply is the scores. */
export function consoleTriageModel(client: ConsoleClient, deps: StageDeps, wait: Wait, runtime: object, title: string): TriageModel {
  return async (prompt, ceilingUsd) => {
    const created = asJson(asJson(await client.request("POST", "/api/console/sessions", { runtime, title, costCeilingUsd: ceilingUsd })).session);
    const path = `/api/console/sessions/${encodeURIComponent(String(created.id))}`;
    try {
      await client.request("POST", `${path}/messages`, { text: prompt });
      const { snapshot, timedOut } = await wait(client, deps, String(created.id), Date.now() + CALL_TIMEOUT_MS, true);
      const done = finishedThread(snapshot);
      const cost = typeof done.usage.costUsd === "number" ? done.usage.costUsd : undefined;
      if (timedOut) return { text: "", costUsd: cost, error: "the triage call timed out" };
      if (threadRefusal(done.error)) return { text: "", costUsd: cost, refused: true };
      if (done.failed) return { text: "", costUsd: cost, error: done.error ?? "the triage call failed" };
      return { text: done.reply ?? "", costUsd: cost };
    } finally { await client.request("POST", `${path}/delete`, {}).catch(() => undefined); }
  };
}

export interface StageInput {
  options: TriageOptions & { provider?: string | undefined; budget: string };
  setup: BatchedSetup | undefined;
  folder: string;
  prePass: PrePassLeads | undefined;
  deps: StageDeps;
  client: ConsoleClient;
  wait: Wait;
  /** The runtime and label the scan itself would use, for a bare `--triage`. */
  scanModel: { model?: string };
  scanLabel: string;
  title: string;
  /** Replaces the console call, for tests. */
  model?: TriageModel;
}

/**
 * Score the units of a new batched scan, then skip and reorder its batches. A failure leaves the batches as they are and
 * says so on stderr: a triage that did not work must never leave code unreviewed.
 */
export async function runTriageStage(input: StageInput): Promise<void> {
  const { options, setup, deps } = input;
  if (options.triage === undefined) return;
  if (!setup) { deps.err("--triage applies to batched scans; this scan runs as one thread, so nothing was triaged"); return; }
  if (setup.resumed) { deps.err("--triage is not applied when resuming: the units still pending were already triaged by the scan that began them"); return; }
  const choice = triageModelChoice(options, input.scanModel, input.scanLabel);
  const model = input.model ?? consoleTriageModel(input.client, deps, input.wait, choice.runtime, input.title);
  const min = triageMin(options);
  const budgetUsd = triageBudget(options, Number(options.budget));
  const units = setup.batches.flatMap(batch => batch.units);
  let result;
  try {
    result = await triageUnits({ units, folder: input.folder, leads: input.prePass?.leads ?? [], model, modelName: choice.label, min, budgetUsd, skipHighRisk: options.triageSkipHighRisk === true });
  } catch (error) { result = { ok: false as const, reason: error instanceof Error ? error.message : String(error), spentUsd: 0, calls: 0 }; }
  if (!result.ok) {
    deps.err(`triage failed (${result.reason}; $${result.spentUsd.toFixed(4)} spent): scanning every unit, nothing is skipped`);
    return;
  }
  recordSkips(setup.ledger, setup.scan.id, result.decisions, min);
  setup.batches = orderBatches(setup.batches, result.decisions);
  deps.err(triageSummary(result, min, budgetUsd, choice.label));
}
