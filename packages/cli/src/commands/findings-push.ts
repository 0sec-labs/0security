/**
 * `0 findings push <file>`: send the result of a scan from a CI job or a laptop to the shared findings server. Settings come from the
 * environment (ZERO_FINDINGS_URL, and a write:findings key in ZERO_FINDINGS_API_KEY) so a pipeline template can switch it on with no
 * flags. It batches under the ingest limits, retries, keeps what the server did not confirm in a spool and re-sends it next run, and
 * records one coverage record per push. A push that fails never fails the build unless --strict is set.
 */
import { UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";
import { homeStateDir, VERSION } from "@0/engine/shared";
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { INGEST_LIMITS } from "../findings-server-bridge.js";
import { UsageError, finishWithError } from "./output.js";
import { FINDINGS_API_KEY_ENV, FINDINGS_KEY_PATTERN, ingestEndpoint } from "./findings-server-upload.js";
import { PushConfigError, buildCoverage, digestOf, parseInput, planBatches, resolveLabels, splitBatch, type Batch, type CoverageRecord, type IngestSizeLimits, type LabelFlags, type PushLabels } from "./findings-push-core.js";
import { DEFAULT_RETRY, realClientDeps, safeText, sendBody, type ClientDeps, type Outcome, type RetryPolicy } from "./findings-push-client.js";
import { Spool } from "./findings-push-spool.js";

const exec = promisify(execFile);
export const FINDINGS_URL_ENV = "ZERO_FINDINGS_URL";
export const FINDINGS_SPOOL_ENV = "ZERO_FINDINGS_SPOOL_DIR";
const MAX_INPUT_BYTES = 256 * 1024 * 1024;

export interface PushOptions extends LabelFlags {
  url?: string; scanScope?: string; strict?: boolean; includeOutOfScope?: boolean; allowInsecureHttp?: boolean;
  spoolDir?: string; retries?: string; format?: string;
}
export interface PushDeps extends ClientDeps {
  env: Record<string, string | undefined>;
  git(args: string[]): Promise<string>;
  readInput(path: string): { text: string; modifiedAt: string };
  hostname(): string;
  limits: IngestSizeLimits;
  policy: RetryPolicy;
  out(text: string): void;
  err(text: string): void;
}

export interface PushResult {
  configured: boolean;
  repo?: string; source?: string; format?: string;
  /** Findings in the file after duplicates and out-of-scope findings were removed. */
  findings: number; duplicates: number; outOfScope: number;
  /** Findings too large for one request that were left out. */
  oversized: number;
  batches: { planned: number; delivered: number; alreadyDelivered: number; spooled: number; rejected: number };
  spool: { replayed: number; remaining: number; rejected: number };
  created: number; known: number;
  coverage?: CoverageRecord;
  /** Why something was not delivered, in words that hold no key. */
  problems: string[];
  /** True when everything the file held reached the server (or was already there). */
  delivered: boolean;
}

const empty = (): PushResult => ({ configured: true, findings: 0, duplicates: 0, outOfScope: 0, oversized: 0, batches: { planned: 0, delivered: 0, alreadyDelivered: 0, spooled: 0, rejected: 0 }, spool: { replayed: 0, remaining: 0, rejected: 0 }, created: 0, known: 0, problems: [], delivered: true });

const gitDefault = async (args: string[]): Promise<string> => (await exec("git", [...UNTRUSTED_GIT_BASE_CONFIG, ...args], { timeout: 10_000 })).stdout;
export const pushDefaults: PushDeps = {
  ...realClientDeps,
  env: process.env,
  git: gitDefault,
  readInput(path) {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw new PushConfigError("The input must be a regular file of at most 256 MB.");
    return { text: readFileSync(path, "utf8"), modifiedAt: stat.mtime.toISOString() };
  },
  hostname: () => hostname(),
  limits: INGEST_LIMITS,
  policy: DEFAULT_RETRY,
  out: text => process.stdout.write(`${text}\n`),
  err: text => process.stderr.write(`${text}\n`),
};

function retriesOf(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 10) throw new UsageError("--retries must be a whole number from 0 to 10.");
  return n;
}

type Stop = "unavailable" | "auth" | "unconfirmed";

export async function runPush(file: string, options: PushOptions, deps: PushDeps = pushDefaults): Promise<PushResult> {
  const url = (options.url ?? deps.env[FINDINGS_URL_ENV] ?? "").trim();
  const key = (deps.env[FINDINGS_API_KEY_ENV] ?? "").trim();
  if (!url || !key) return { ...empty(), configured: false };
  if (!FINDINGS_KEY_PATTERN.test(key)) throw new PushConfigError(`${FINDINGS_API_KEY_ENV} is not a findings API key.`);
  let endpoint: URL;
  try { endpoint = ingestEndpoint(url, options.allowInsecureHttp); } catch (error) { throw new PushConfigError(error instanceof Error ? error.message : String(error)); }

  const input = deps.readInput(file);
  const labels = await resolveLabels(options, deps.env, deps.git, deps.hostname());
  const parsed = parseInput(input.text, { includeOutOfScope: options.includeOutOfScope });
  const coverage = buildCoverage({ labels, parsed, version: VERSION, scanScope: options.scanScope, fileTimeIso: input.modifiedAt });
  const plan = planBatches(parsed, coverage, deps.limits);
  const policy = { ...deps.policy, retries: retriesOf(options.retries, deps.policy.retries) };
  const spool = new Spool(options.spoolDir || deps.env[FINDINGS_SPOOL_ENV] || join(homeStateDir(), "findings-spool"));

  const result: PushResult = { ...empty(), repo: labels.repo, source: labels.source, format: parsed.format, findings: parsed.items.length, duplicates: parsed.duplicates, outOfScope: parsed.outOfScope, oversized: plan.oversized, coverage };
  if (plan.oversized) { result.problems.push(`${plan.oversized} finding${plan.oversized === 1 ? " is" : "s are"} too large for one request and left out.`); result.delivered = false; }
  result.batches.planned = plan.batches.length;
  let stopped: Stop | undefined;
  const problem = (text: string): void => { if (!result.problems.includes(text)) result.problems.push(text); };

  const attempt = async (labelsOf: PushLabels, body: string): Promise<Outcome> => sendBody(endpoint, key, labelsOf, body, policy, deps);
  const stopFor = (outcome: Outcome): void => { if (outcome.kind === "unavailable" || outcome.kind === "auth" || outcome.kind === "unconfirmed") stopped = outcome.kind; };

  // 1. What an earlier run could not deliver goes first.
  for (const entry of spool.list()) {
    if (spool.delivered(entry.digest)) { spool.remove(entry.digest); continue; }
    if (stopped) { result.spool.remaining++; continue; }
    const outcome = await attempt(entry.labels, entry.body);
    if (outcome.kind === "ok") { spool.remove(entry.digest); spool.markDelivered(entry.digest); result.spool.replayed++; tally(result, outcome); continue; }
    stopFor(outcome);
    if (outcome.kind === "rejected" || outcome.kind === "too-large") { spool.reject(entry.digest); result.spool.rejected++; problem(`A spooled push for ${entry.labels.repo} was refused and set aside: ${outcome.reason}`); continue; }
    result.spool.remaining++;
    problem(outcome.reason);
    spool.add({ ...entry, attempts: entry.attempts + 1 });
  }

  // 2. This run's batches.
  const queue: Batch[] = [...plan.batches];
  const keep = (batch: Batch, outcome: Outcome | undefined): void => {
    const added = spool.add({ v: 1, digest: digestOf(labels.repo, labels.source, batch.body), labels, createdAt: new Date().toISOString(), attempts: outcome ? 1 : 0, body: batch.body });
    if (added) result.batches.spooled++; else { result.batches.rejected++; problem("The spool is full, so a batch was dropped. Clear the spool folder or fix the server."); }
    result.delivered = false;
  };
  while (queue.length) {
    const batch = queue.shift()!;
    const digest = digestOf(labels.repo, labels.source, batch.body);
    if (spool.delivered(digest)) { result.batches.alreadyDelivered++; continue; }
    if (stopped) { keep(batch, undefined); continue; }
    const outcome = await attempt(labels, batch.body);
    if (outcome.kind === "ok") { spool.markDelivered(digest); result.batches.delivered++; tally(result, outcome); continue; }
    if (outcome.kind === "too-large") {
      const halves = splitBatch(batch, parsed, coverage);
      if (halves) { queue.unshift(...halves); result.batches.planned++; continue; }
    }
    if (outcome.kind === "rejected" || outcome.kind === "too-large") { result.batches.rejected++; result.delivered = false; problem(`A batch was refused: ${outcome.reason}`); continue; }
    stopFor(outcome);
    problem(outcome.reason);
    keep(batch, outcome);
  }
  result.spool.remaining = spool.list().length;
  if (result.spool.remaining) result.delivered = false;
  if (result.spool.rejected) result.delivered = false;
  return result;
}

function tally(result: PushResult, outcome: Extract<Outcome, { kind: "ok" }>): void {
  result.created += outcome.reply.created;
  result.known += outcome.reply.known;
}

/** "1 batch", "2 batches", "2 findings": a word ending in s, x, z, ch or sh takes "es". */
export const count = (n: number, word: string): string => `${n} ${n === 1 ? word : /(?:s|x|z|ch|sh)$/.test(word) ? `${word}es` : `${word}s`}`;

export function describePush(result: PushResult): string {
  if (!result.configured) return `findings push: ${FINDINGS_URL_ENV} and ${FINDINGS_API_KEY_ENV} are not both set, so nothing was sent.`;
  const { batches, spool } = result;
  const lines = [`${result.delivered ? "Pushed" : "Pushed with problems:"} ${count(result.findings, "finding")} for ${result.repo} (${result.source}): ${result.created} new, ${result.known} already known; ${batches.delivered} of ${count(batches.planned, "batch")} sent${batches.alreadyDelivered ? `, ${batches.alreadyDelivered} sent earlier` : ""}${result.duplicates ? `; ${count(result.duplicates, "duplicate")} collapsed` : ""}${result.outOfScope ? `; ${result.outOfScope} out of scope left out` : ""}.`];
  if (spool.replayed) lines.push(`Re-sent ${count(spool.replayed, "batch")} kept from earlier runs.`);
  if (batches.spooled || spool.remaining) lines.push(`${count(spool.remaining, "batch")} waiting in the spool; the next push sends ${spool.remaining === 1 ? "it" : "them"} first.`);
  for (const text of result.problems) lines.push(`  ${text}`);
  return lines.join("\n");
}

export function registerFindingsPushCommand(parent: Command, deps: PushDeps = pushDefaults): void {
  parent.command("push")
    .description("Push a scan's findings to the shared findings server from a CI job or a laptop: batched under the server's limits, retried, spooled when the server is down, with a coverage record. A failed push does not fail the build unless --strict is set.")
    .argument("<file>", "SARIF 2.1.0 file or `0security scan --format json` output")
    .option("--url <url>", `Findings server URL (default: ${FINDINGS_URL_ENV}); the key comes from ${FINDINGS_API_KEY_ENV}`)
    .option("--repo <owner/name>", "Repository label (default: the CI job's, else the clone's origin)")
    .option("--source <label>", "Name of this CI system or machine (default: detected from the CI environment, else local-<host>)")
    .option("--ref <ref>", "Branch or ref label (default: the CI job's, else the current branch)")
    .option("--commit <sha>", "Commit label (default: the CI job's, else HEAD)")
    .option("--scan-scope <label>", "How much was scanned, for the coverage record: for example full, diff or a folder (default: unspecified)")
    .option("--spool-dir <dir>", `Where unsent batches wait for the next push (default: ${FINDINGS_SPOOL_ENV}, else ~/.0/findings-spool)`)
    .option("--retries <n>", "Retries per request after the first try, with exponential backoff (default 3, at most 10)")
    .option("--strict", "Exit 1 when anything was not delivered (and 2 on a configuration problem); without it a failed push exits 0")
    .option("--include-out-of-scope", "Also send findings the declared scope labelled out of scope; they are skipped by default")
    .option("--allow-insecure-http", "Allow sending the key to an http:// URL that is not on this machine (default: refuse)")
    .option("--format <format>", "Output: text or json", "text")
    .action(async (file: string, options: PushOptions) => {
      const json = options.format === "json";
      try {
        if (options.format !== "text" && options.format !== "json") throw new UsageError("--format must be text or json.");
        retriesOf(options.retries, 0);
        const result = await runPush(file, options, deps);
        deps.out(json ? JSON.stringify(result) : describePush(result));
        if (!result.configured && options.strict) process.exitCode = 2;
        else if (result.configured && !result.delivered && options.strict) process.exitCode = 1;
      } catch (error) {
        if (error instanceof UsageError) { finishWithError(error, { err: deps.err }, json); return; }
        const message = safeText(error instanceof Error ? error.message : String(error), deps.env[FINDINGS_API_KEY_ENV] ?? "\u0000");
        deps.err(json ? JSON.stringify({ error: message }) : `findings push: ${message}`);
        if (options.strict) process.exitCode = error instanceof PushConfigError ? 2 : 1;
      }
    });
}
