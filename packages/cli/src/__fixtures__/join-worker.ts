/**
 * A `--join` worker process for tests: the real claim loop and HTTP client from `scan-join.ts`, with a fake model in
 * place of the batch thread. Settings come from the environment; every batch it runs is printed as one JSON line
 * (`{"ran":n}`) before it starts, and the result as the last line.
 */
import type { Finding } from "@0/engine/shared";
import { HeadMismatchError, joinLedger, LedgerHttpClient } from "../scan-join.js";

/** A finding as a batch thread stores it: SQL built from request input at a file and line. */
function fakeFinding(id: string, path: string, line: number, severity: Finding["severity"]): Finding {
  return {
    id, templateId: "source-review", title: `SQL injection in ${path}`, description: `User input reaches a SQL query at ${path}:${line}.`,
    severity, category: "sql-injection", status: "discovered", timestamp: 1,
    evidence: { request: `${path}:${line}`, response: "db.query(\"SELECT * FROM users WHERE id = \" + req.query.id)", analysis: "The id is concatenated into the query." },
    reviewAnnotation: { path, startLine: line, endLine: line + 1 },
  };
}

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
      // The fake model spends its share (times the factor) and finds one flaw per batch, plus (with JOIN_SHARED) the same
      // flaw in a helper every batch calls, which each worker reports on its own.
      const records = [fakeFinding(`${name}-${batch.index}-own`, batch.units[0]!.path, batch.index + 1, "high")];
      if (env.JOIN_SHARED) records.push(fakeFinding(`${name}-${batch.index}-shared`, "src/shared.js", 10, "critical"));
      return { reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: share * costFactor, threadId: `${name}-${batch.index}`, evidence: { findings: records.map(record => ({ id: record.id, path: record.reviewAnnotation!.path })), records } };
    },
  });
  process.stdout.write(`${JSON.stringify({ result })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), headMismatch: error instanceof HeadMismatchError })}\n`);
  process.exitCode = 2;
}
