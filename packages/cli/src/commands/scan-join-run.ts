/**
 * `0security scan <folder> --join <url> --scan-id <id>`: the scan command's side of a remote worker. The claim loop and
 * the HTTP client are in `../scan-join.ts`; this checks the flags, finds the token and runs each claimed batch with the
 * batched scan's own runner.
 */
import type { Batch } from "@0/engine";
import { discoverLocalEngine } from "../local-engine.js";
import type { BatchOutcome } from "../scan-batches.js";
import { coordinatorUrl, joinLedger, joinSummary, LedgerHttpClient } from "../scan-join.js";
import { UsageError } from "./output.js";
import type { PassContext, ScanOptions } from "./scan.js";

/** Without --timeout, a --join worker gets the whole-scan limit of a scan of this many batches. */
export const JOIN_DEFAULT_BATCHES = 100;

/** `--join` runs batches for another process's coordinator; the flags that plan, own or read a local ledger do not go with it. */
export function validateJoinOptions(options: ScanOptions, passes: number, gitTarget: boolean): void {
  if (options.join === undefined) {
    if (options.scanId !== undefined) throw new UsageError("--scan-id is for --join.");
    return;
  }
  if (options.scanId === undefined) throw new UsageError("--join needs --scan-id <id>: the coordinator's scan id.");
  coordinatorUrl(options.join, options.allowInsecureHttp === true);
  const clash = ([
    [options.serveLedger || options.workers !== undefined, "--serve-ledger or --workers"], [options.resume !== undefined, "--resume"], [options.rescan !== undefined, "--rescan"],
    [options.coverage !== undefined, "--coverage"], [options.batches === "off", "--batches off"], [passes > 1, "--passes"], [Boolean(options.engineUrl || options.computer), "--engine-url or --computer"],
    [Boolean(options.diff), "--diff"], [Boolean(options.targetUrl), "--target-url"],
  ] as const).find(([on]) => on);
  if (clash) throw new UsageError(`--join cannot be combined with ${clash[1]}: the coordinator plans the batches and owns the ledger.`);
  if (gitTarget) throw new UsageError("--join scans a checkout on this machine at the coordinator's commit, not a git URL.");
}

/** The coordinator's token: ZERO_LEDGER_TOKEN, else the token of a console on this machine at the --join address. */
export function joinToken(url: string, dbPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ZERO_LEDGER_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const local = discoverLocalEngine(dbPath ? { dbPath } : {});
  if (local && new URL(local.url).origin === new URL(url).origin) return local.token;
  throw new UsageError("Set ZERO_LEDGER_TOKEN to the coordinator's engine token (the value of its --engine-token-env variable), or its console's control token; a console on this machine at the --join address is found without it.");
}

type BatchRunner = (ctx: PassContext, batch: Batch, totalBatches: number, budgetUsd: number) => Promise<BatchOutcome>;

/** Claim batches from the coordinator, run each with the batched scan's runner, and report them back. */
export async function runJoinedScan(ctx: PassContext, runOneBatch: BatchRunner, gitHeadOf: (folder: string) => Promise<string | undefined>): Promise<void> {
  const { deps, resolved, options } = ctx;
  const gitHead = await gitHeadOf(resolved.folder);
  if (!gitHead) throw new UsageError("--join needs a git checkout of the coordinator's commit; this folder has no git HEAD.");
  const changed = await deps.changedFiles(resolved.folder).catch(() => undefined);
  if (changed?.size) deps.err(`warning: this checkout has ${changed.size} uncommitted change${changed.size === 1 ? "" : "s"}; the batches are reviewed as they are on disk, not as committed at ${gitHead.slice(0, 12)}`);
  const client = new LedgerHttpClient({ url: options.join!, token: joinToken(options.join!, options.dbPath), scanId: options.scanId!, allowInsecureHttp: options.allowInsecureHttp === true });
  deps.err(`worker for scan ${options.scanId}: claiming batches from ${new URL(options.join!).origin} at ${gitHead.slice(0, 12)}`);
  const result = await joinLedger({
    client, gitHead, log: deps.err, sleep: deps.sleep, deadline: ctx.deadline, shouldStop: () => ctx.interrupt?.requested() === true,
    run: (batch, share, totalBatches) => runOneBatch(ctx, batch, totalBatches ?? batch.index + 1, share),
  });
  deps.err(joinSummary(result));
  if (options.format === "json") deps.out(`${JSON.stringify({ worker: { scanId: options.scanId, gitHead, ...result } }, null, 2)}\n`);
  if (result.interrupted || result.timedOut || result.budgetHit || result.batches.some(item => !item.reviewed)) process.exitCode = 3;
}
