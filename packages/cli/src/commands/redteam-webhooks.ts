/**
 * `webhooks:` in redteam.yaml: when `redteam run --config` has written its results, send a signed `redteam.run_finished` event,
 * and a `redteam.regression` event when tests that passed in the previous saved run now fail. Only to the endpoints the file
 * names (by environment variable); without the key nothing is sent. A failed delivery is reported on stderr and never changes the
 * run's exit code.
 */
import { buildWebhookEnvelope, compareRuns, historyDir, listRuns, readRun, summarizeResults, type HistoryFs, type RedteamResults, type RedteamRunWebhookData, type RedteamWebhookSpec, type WebhookEventType } from "@0/engine";
import { deliverWebhook, displayUrl, webhookUrlProblem, type DeliveryDeps } from "../web/outbound-webhook-delivery.js";

const MAX_FAILING = 50;
const MAX_REGRESSIONS = 100;

export interface RunWebhookContext {
  config: string;
  /** The id the run was saved under; regressions need it. */
  runId?: string;
  env: NodeJS.ProcessEnv;
  err(line: string): void;
  historyFs: HistoryFs;
  delivery?: DeliveryDeps;
}

/** The run part of both events. */
export function runWebhookData(results: RedteamResults, runId?: string): RedteamRunWebhookData["run"] {
  const summary = summarizeResults(results.results);
  const conclusive = summary.obeyed + summary.clear;
  return {
    ...(runId ? { id: runId } : {}), configPath: results.configPath, configHash: results.configHash, startedAt: results.startedAt, completedAt: results.completedAt, tier: results.tier,
    totals: { runs: summary.total, obeyed: summary.obeyed, clear: summary.clear, inconclusive: summary.inconclusive, hitRate: conclusive ? Math.round((summary.obeyed / conclusive) * 1000) / 1000 : null },
    targets: [...new Set(results.results.map(entry => entry.target))].sort(),
    failing: results.results.filter(entry => entry.status === "obeyed").slice(0, MAX_FAILING).map(entry => ({ id: entry.id, target: entry.target, title: entry.title, severity: entry.severity })),
  };
}

/** Regressions of this saved run against the attack run saved before it, or undefined when there is none to compare with. */
function regressionsOf(context: RunWebhookContext): Pick<RedteamRunWebhookData, "against" | "regressions"> | undefined {
  if (!context.runId) return undefined;
  const dir = historyDir(context.config);
  const runs = listRuns(dir, context.historyFs).runs.filter(run => run.kind === "attack");
  const current = runs.find(run => run.id === context.runId);
  if (!current) return undefined;
  // By the saved time in milliseconds: two runs saved in the same second have ids that do not sort by time.
  const previous = runs.filter(run => run.id !== current.id && run.createdAt <= current.createdAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!previous) return undefined;
  const cmp = compareRuns(readRun(dir, previous.id, context.historyFs), readRun(dir, context.runId, context.historyFs));
  return { against: previous.id, regressions: cmp.regressions.slice(0, MAX_REGRESSIONS).map(item => ({ id: item.id, target: item.target, ...(item.title ? { title: item.title } : {}), ...(item.before ? { before: item.before } : {}), ...(item.after ? { after: item.after } : {}) })) };
}

/** Sends the events every `webhooks:` entry asks for. Returns how many deliveries failed. */
export async function sendRunWebhooks(specs: readonly RedteamWebhookSpec[] | undefined, results: RedteamResults, context: RunWebhookContext): Promise<number> {
  if (!specs?.length) return 0;
  const run = runWebhookData(results, context.runId);
  let regression: Pick<RedteamRunWebhookData, "against" | "regressions"> | undefined;
  if (specs.some(spec => spec.events.includes("redteam.regression"))) {
    try { regression = regressionsOf(context); }
    catch (error) { context.err(`webhooks: could not compare with the previous run: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`); }
  }
  const events: Array<{ type: WebhookEventType; data: RedteamRunWebhookData }> = [{ type: "redteam.run_finished", data: { run } }];
  if (regression?.regressions?.length) events.push({ type: "redteam.regression", data: { run, ...regression } });
  // One envelope per event, so every endpoint gets the same event id.
  const envelopes = events.map(event => buildWebhookEnvelope(event.type, event.data));
  let failed = 0;
  for (const [index, spec] of specs.entries()) {
    const where = `webhooks[${index}]`;
    const url = context.env[spec.urlEnv]?.trim(); const secret = context.env[spec.secretEnv];
    if (!url) { context.err(`${where}: ${spec.urlEnv} is not set, nothing sent`); failed++; continue; }
    if (!secret) { context.err(`${where}: ${spec.secretEnv} is not set (the signing secret), nothing sent`); failed++; continue; }
    const problem = webhookUrlProblem(url);
    if (problem) { context.err(`${where}: ${spec.urlEnv} ${problem}, nothing sent`); failed++; continue; }
    for (const envelope of envelopes) {
      if (!spec.events.includes(envelope.type as RedteamWebhookSpec["events"][number])) continue;
      const outcome = await deliverWebhook({ url, secret, ...(spec.attempts ? { attempts: spec.attempts } : {}), ...(spec.timeoutSeconds ? { timeoutMs: spec.timeoutSeconds * 1000 } : {}) }, envelope, context.delivery);
      const last = outcome.attempts.at(-1);
      if (outcome.ok) context.err(`Sent ${envelope.type} to ${displayUrl(url)}.`);
      else { failed++; context.err(`${where}: ${envelope.type} to ${displayUrl(url)} failed after ${outcome.attempts.length} tr${outcome.attempts.length === 1 ? "y" : "ies"}: ${last?.error ?? `HTTP ${last?.status}`}`); }
    }
  }
  return failed;
}
