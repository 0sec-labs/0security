import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger, type LedgerCoordinatorOptions } from "@0/engine/storage";
import type { Batch } from "@0/engine";
import { handleScanLedgerRequest } from "./web/scan-ledger-routes.js";
import { LedgerRequestError, runLedgerWorker, type LedgerEndpoint, type LedgerWorkerInput, type RemoteBatchOutcome } from "./scan-ledger-worker.js";

const TOKEN = "control-token";
const HEAD = "a".repeat(40);
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A coordinator in this process: the real routes over HTTP on a fresh ledger with one unit per batch. */
async function coordinator(input: { batches: number; budgetUsd?: number; options?: LedgerCoordinatorOptions }) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-worker-"));
  dirs.push(dir);
  const dbPath = join(dir, "db.sqlite");
  const ledger = new CoverageLedger(dbPath);
  const scan = ledger.createScan(
    { folder: "/repo", label: "/repo", gitHead: HEAD, batchSize: 1, budgetUsd: input.budgetUsd ?? 10 },
    Array.from({ length: input.batches }, (_, batch) => ({ id: "u" + batch, kind: "http-route", path: "src/f" + batch + ".js", batch })),
  );
  ledger.close();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    void handleScanLedgerRequest(req, res, pathname, { dbPath, controlToken: TOKEN, ...(input.options ? { coordinatorOptions: input.options } : {}) }).then(handled => {
      if (!handled) { res.statusCode = 404; res.end("{}"); }
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const endpoint: LedgerEndpoint = { url: "http://127.0.0.1:" + address.port, token: TOKEN, scanId: scan.id };
  const read = <T>(fn: (ledger: CoverageLedger) => T): T => {
    const check = new CoverageLedger(dbPath);
    try { return fn(check); } finally { check.close(); }
  };
  return {
    endpoint,
    statuses: () => read(l => Object.fromEntries(l.units(scan.id).map(unit => [unit.batch, unit.status]))),
    spentUsd: () => read(l => l.getScan(scan.id)?.spentUsd ?? 0),
    findings: () => read(l => l.batchFindings(scan.id)),
  };
}

const reviewed = (batch: Batch, costUsd: number): RemoteBatchOutcome => ({
  reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd, threadId: "thread-" + batch.index + "-" + Math.random().toString(36).slice(2, 8),
  findings: [{ id: "finding-" + batch.index, path: batch.units[0]!.path, title: "SQL injection" }],
});

const failed = (cause: "provider_connection" | "provider_auth" | "provider_rate_limit", message: string = cause): RemoteBatchOutcome => ({
  reviewed: false, budgetExhausted: false, timedOut: false, failed: true, costUsd: 0.01, threadId: "thread-failed",
  failure: { cause, transient: cause !== "provider_auth", message },
});

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function worker(endpoint: LedgerEndpoint, run: LedgerWorkerInput["run"], extra: Partial<LedgerWorkerInput> = {}) {
  return runLedgerWorker({ endpoint, gitHead: HEAD, run, pollEveryMs: 10, sleep: () => delay(1), ...extra });
}

describe("runLedgerWorker against the scan ledger routes", () => {
  it("claims, renews, uploads findings and cost, and stops when nothing is pending", async () => {
    const c = await coordinator({ batches: 3, budgetUsd: 3 });
    const sent: string[] = [];
    const endpoint = { ...c.endpoint, fetch: ((url: string, init?: RequestInit) => { sent.push(new URL(url).pathname); return fetch(url, init); }) as typeof fetch };
    const result = await worker(endpoint, async (batch, budget) => { await delay(60); return reviewed(batch, budget / 2); }, { renewEveryMs: 15 });

    expect(result.stoppedBy).toBe("no_pending");
    expect(result.batches.map(b => [b.batch, b.result])).toEqual([[0, "complete"], [1, "complete"], [2, "complete"]]);
    expect(c.statuses()).toEqual({ 0: "reviewed", 1: "reviewed", 2: "reviewed" });
    expect(c.findings().map(row => row.findings)).toEqual([0, 1, 2].map(n => [{ id: "finding-" + n, path: "src/f" + n + ".js", title: "SQL injection" }]));
    expect(c.spentUsd()).toBeCloseTo(result.spentUsd, 10);
    expect(sent.filter(path => path.endsWith("/lease")).length).toBeGreaterThan(0);
  });

  it("keeps a batch that runs past the lease lifetime by renewing it", async () => {
    const c = await coordinator({ batches: 1, options: { leaseTtlMs: 150 } });
    const result = await worker(c.endpoint, async batch => { await delay(450); return reviewed(batch, 0.1); }, { renewEveryMs: 30 });
    expect(result.batches[0]?.result).toBe("complete");
    expect(c.statuses()).toEqual({ 0: "reviewed" });
  });

  it("aborts a batch whose lease is gone and still books its cost as a late result", async () => {
    const c = await coordinator({ batches: 1, options: { leaseTtlMs: 80 } });
    let aborted = false;
    const result = await worker(c.endpoint, async (_batch, _budget, signal) => {
      await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve()); setTimeout(resolve, 3000); });
      aborted = signal.aborted;
      return { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, costUsd: 0.25, error: "lease lost" };
    }, { renewEveryMs: 200 });
    expect(aborted).toBe(true);
    expect(result.batches[0]?.result).toBe("late");
    expect(c.spentUsd()).toBeCloseTo(0.25, 10);
    expect(c.statuses()).toEqual({ 0: "pending" });
  });

  it("lets several workers drain one scan without running a batch twice", async () => {
    const c = await coordinator({ batches: 12, budgetUsd: 12 });
    const ran: number[] = [];
    const run: LedgerWorkerInput["run"] = async (batch, budget) => { ran.push(batch.index); await delay(5 + Math.floor(Math.random() * 25)); return reviewed(batch, budget / 4); };
    const results = await Promise.all([1, 2, 3].map(() => worker(c.endpoint, run)));

    expect([...ran].sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, n) => n));
    expect(results.every(r => r.stoppedBy === "no_pending")).toBe(true);
    expect(Object.values(c.statuses()).every(status => status === "reviewed")).toBe(true);
    expect(c.findings()).toHaveLength(12);
    expect(c.spentUsd()).toBeCloseTo(results.reduce((sum, r) => sum + r.spentUsd, 0), 10);
  });

  it("refuses to work on a checkout at another commit", async () => {
    const c = await coordinator({ batches: 2 });
    let ran = 0;
    const attempt = worker(c.endpoint, async batch => { ran++; return reviewed(batch, 0.1); }, { gitHead: "b".repeat(40) });
    await expect(attempt).rejects.toBeInstanceOf(LedgerRequestError);
    await expect(attempt).rejects.toMatchObject({ status: 409 });
    expect(ran).toBe(0);
    expect(c.statuses()).toEqual({ 0: "pending", 1: "pending" });
  });

  it("runs each batch within its budget share and stops when the shared budget is spent", async () => {
    const c = await coordinator({ batches: 4, budgetUsd: 1 });
    const shares: number[] = [];
    // Every thread overruns its share by the most the coordinator accepts.
    const result = await worker(c.endpoint, async (batch, budget) => { shares.push(budget); return reviewed(batch, budget * 2); });

    expect(result.stoppedBy).toBe("budget_exhausted");
    expect(shares).toHaveLength(3);
    expect(shares[0]).toBeCloseTo(0.25, 10);
    expect(shares.every((share, n) => n === 0 || share < shares[n - 1]!)).toBe(true);
    expect(c.spentUsd()).toBeLessThanOrEqual(1 + 1e-9);
    expect(c.statuses()[3]).toBe("pending");
    expect(result.unreportedUsd).toBe(0);
  });

  it("reports the cost the coordinator would refuse instead of losing the result", async () => {
    const c = await coordinator({ batches: 1, budgetUsd: 1 });
    const result = await worker(c.endpoint, async (batch, budget) => reviewed(batch, budget * 3));
    const share = result.batches[0]!.outcome.costUsd! / 3;
    expect(result.batches[0]?.result).toBe("complete");
    expect(c.spentUsd()).toBeCloseTo(share * 2, 10);
    expect(result.unreportedUsd).toBeCloseTo(share, 10);
  });

  it("retries transient failures through the coordinator, parks final ones, and leaves ceiling hits pending", async () => {
    const c = await coordinator({ batches: 3 });
    const runs = new Map<number, number>();
    const result = await worker(c.endpoint, async batch => {
      const n = (runs.get(batch.index) ?? 0) + 1;
      runs.set(batch.index, n);
      if (batch.index === 0 && n === 1) return failed("provider_connection");
      if (batch.index === 1) return failed("provider_auth");
      if (batch.index === 2) return { reviewed: false, budgetExhausted: true, timedOut: false, failed: false, costUsd: 0.05, threadId: "thread-ceiling" };
      return reviewed(batch, 0.1);
    });

    expect(result.stoppedBy).toBe("no_pending");
    expect(Object.fromEntries(runs)).toEqual({ 0: 2, 1: 1, 2: 1 });
    expect(c.statuses()).toEqual({ 0: "reviewed", 1: "failed", 2: "pending" });
  });

  it("holds back claims for as long as a rate-limited provider asked", async () => {
    const c = await coordinator({ batches: 1 });
    const waits: number[] = [];
    let clock = Date.now();
    let n = 0;
    const result = await worker(c.endpoint, async batch => (++n === 1 ? failed("provider_rate_limit", "429 Too Many Requests, retry after 7s") : reviewed(batch, 0.1)), {
      now: () => clock,
      sleep: async ms => { waits.push(ms); clock += ms; await delay(1); },
    });
    expect(n).toBe(2);
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(7000);
    expect(result.batches.map(b => b.outcome.reviewed)).toEqual([false, true]);
    expect(c.statuses()).toEqual({ 0: "reviewed" });
  });

  it("uploads a result again after a lost response without counting it twice", async () => {
    const c = await coordinator({ batches: 1 });
    let dropped = false;
    const endpoint = { ...c.endpoint, fetch: (async (url: string, init?: RequestInit) => {
      const response = await fetch(url, init);
      if (url.endsWith("/result") && !dropped) { dropped = true; return new Response("bad gateway", { status: 502 }); }
      return response;
    }) as typeof fetch };
    const result = await worker(endpoint, async batch => reviewed(batch, 0.4));
    expect(dropped).toBe(true);
    expect(result.batches[0]?.result).toBe("complete");
    expect(c.spentUsd()).toBeCloseTo(0.4, 10);
    expect(c.findings()).toHaveLength(1);
  });
});
