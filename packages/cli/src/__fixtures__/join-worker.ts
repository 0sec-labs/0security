/**
 * A `--join` worker process for tests: the real claim loop and HTTP client from `scan-join.ts`, with a fake model in
 * place of the batch thread. Settings come from the environment; every batch it runs is printed as one JSON line
 * (`{"ran":n}`) before it starts, and the result as the last line.
 */
import { HeadMismatchError, joinLedger, LedgerHttpClient } from "../scan-join.js";

const env = process.env;
const delayMs = Number(env.JOIN_DELAY_MS ?? 30);
const costFactor = Number(env.JOIN_COST_FACTOR ?? 1);
const name = env.JOIN_NAME ?? "worker";

const client = new LedgerHttpClient({ url: env.JOIN_URL!, token: env.JOIN_TOKEN!, scanId: env.JOIN_SCAN!, timeoutMs: 5_000 });
try {
  const result = await joinLedger({
    client,
    gitHead: env.JOIN_HEAD!,
    pollMs: 40,
    renewEveryMs: Number(env.JOIN_RENEW_MS ?? 100),
    run: async (batch, share) => {
      process.stdout.write(`${JSON.stringify({ ran: batch.index, share, units: batch.units.map(unit => unit.id) })}\n`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      // The fake model spends its share (times the factor) and finds one flaw per batch.
      return { reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: share * costFactor, threadId: `${name}-${batch.index}`, evidence: { findings: [{ id: `finding-${batch.index}`, path: batch.units[0]!.path }] } };
    },
  });
  process.stdout.write(`${JSON.stringify({ result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), headMismatch: error instanceof HeadMismatchError })}\n`);
  process.exitCode = 2;
}
