/**
 * `scan --join`: worker processes that claim batches from a coordinator over HTTP. The coordinator here is this test
 * process, as `scan --serve-ledger` is: it serves the claim / lease / result routes on its ledger and runs its own
 * in-process worker. The workers are real child processes running the real claim loop with a fake model.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger, LedgerCoordinator, osecDB, resetCoordinatorRateLimits } from "@0/engine/storage";
import { mergeScanFindings } from "./scan-rescan.js";
import { retainedScanSnapshot } from "./web/report-artifacts.js";
import { handleScanLedgerRequest } from "./web/scan-ledger-routes.js";
import { coordinatorUrl, HeadMismatchError, joinLedger, LedgerHttpClient, LedgerHttpError, parseClaimUnits } from "./scan-join.js";
import { drainLedgerWithWorkers, parseWorkerCount, serveCoordinatorOptions } from "./scan-serve-ledger.js";
import type { BatchOutcome } from "./scan-batches.js";

const TOKEN = "coordinator-control-token";
const HEAD = "a".repeat(40);
/** Long enough that a loaded machine's renewals keep a live lease; the kill test uses a short one to see it lapse. */
const LEASE_TTL_MS = 10_000;
const here = fileURLToPath(new URL(".", import.meta.url));
/** The package folder, so `--import tsx` resolves the package's own tsx (a direct child process, so a kill reaches the worker). */
const packageDir = resolve(here, "..");
const fixture = join(here, "__fixtures__", "join-worker.ts");

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  resetCoordinatorRateLimits();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A coordinator: a ledger with `batches` batches of two units, and its HTTP routes on a loopback port. */
async function coordinator(input: { batches: number; budgetUsd: number; leaseTtlMs?: number; engineBearer?: string }) {
  const leaseTtlMs = input.leaseTtlMs ?? LEASE_TTL_MS;
  const dir = mkdtempSync(join(tmpdir(), "scan-join-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "db.sqlite");
  const ledger = new CoverageLedger(dbPath);
  cleanups.push(() => ledger.close());
  const units = Array.from({ length: input.batches * 2 }, (_, i) => ({ id: `u${i}`, kind: "http-route", path: `src/f${i}.js`, startLine: 1, batch: Math.floor(i / 2) }));
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: HEAD, batchSize: 2, budgetUsd: input.budgetUsd }, units);
  const server: Server = createServer((req, res) => {
    void handleScanLedgerRequest(req, res, new URL(req.url ?? "/", "http://x").pathname, { dbPath, controlToken: TOKEN, ...(input.engineBearer ? { engineBearer: input.engineBearer } : {}), coordinatorOptions: { leaseTtlMs } })
      .then(handled => { if (!handled) { res.statusCode = 404; res.end("{}"); } })
      .catch(error => { res.statusCode = 500; res.end(JSON.stringify({ error: String(error) })); });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  /** The coordinator's own in-process worker (`--serve-ledger`), with the same fake model. */
  const serve = (ran: number[]) => drainLedgerWithWorkers({
    coordinator: new LedgerCoordinator(ledger, { ...serveCoordinatorOptions({ batchTimeoutSeconds: 1 }), leaseTtlMs }),
    scanId: scan.id, gitHead: HEAD, batches: [], workers: parseWorkerCount("1"), renewEveryMs: 100,
    sleep: ms => new Promise(done => setTimeout(done, Math.min(ms, 40))),
    run: async (batch, share): Promise<BatchOutcome> => {
      ran.push(batch.index);
      await new Promise(done => setTimeout(done, 30));
      return { reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: share, threadId: `coordinator-${batch.index}`, evidence: { findings: [{ id: `finding-${batch.index}` }] } };
    },
  });
  return { ledger, scan, url, serve, dbPath };
}

type WorkerLine = { ran?: number; share?: number; result?: { batches: Array<{ batch: number; reviewed: boolean; accepted: string }>; spentUsd: number; budgetHit: boolean; stopReason?: string }; error?: string; headMismatch?: boolean };

/** A `--join` worker process. `ran` fills as it starts batches; `done` resolves with its last line and exit code. */
function worker(url: string, scanId: string, env: Record<string, string> = {}) {
  const lines: WorkerLine[] = [];
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", fixture], {
    cwd: packageDir,
    env: { ...process.env, JOIN_URL: url, JOIN_TOKEN: TOKEN, JOIN_SCAN: scanId, JOIN_HEAD: HEAD, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let buffer = "";
  let stderr = "";
  const listeners: Array<() => void> = [];
  child.stdout!.on("data", chunk => {
    buffer += String(chunk);
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.startsWith("{")) { lines.push(JSON.parse(line) as WorkerLine); for (const listener of listeners) listener(); }
    }
  });
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  const done = new Promise<{ code: number | null; last?: WorkerLine; stderr: string }>(settle => {
    child.on("exit", code => settle({ code, last: lines.at(-1), stderr }));
    child.on("error", error => settle({ code: -1, stderr: `${stderr}\n${error.message}` }));
  });
  const started = () => new Promise<number>((settle, reject) => {
    const check = () => { const first = lines.find(line => line.ran !== undefined); if (first) settle(first.ran!); };
    listeners.push(check); check();
    void done.then(() => reject(new Error(`worker exited before it started a batch: ${stderr.slice(-500)}`)));
  });
  return { child, lines, done, started, ran: () => lines.flatMap(line => line.ran !== undefined ? [line.ran] : []) };
}

describe("scan --join workers against a --serve-ledger coordinator", () => {
  it("reviews every batch exactly once across two worker processes and the coordinator, within one shared budget", async () => {
    const budgetUsd = 1;
    const c = await coordinator({ batches: 10, budgetUsd });
    const a = worker(c.url, c.scan.id, { JOIN_NAME: "a" });
    const b = worker(c.url, c.scan.id, { JOIN_NAME: "b" });
    // Both workers are up and claiming before the coordinator's own worker starts.
    await Promise.all([a.started(), b.started()]);
    const own: number[] = [];
    const served = await c.serve(own);
    const [doneA, doneB] = await Promise.all([a.done, b.done]);
    expect(doneA.code, doneA.stderr).toBe(0);
    expect(doneB.code, doneB.stderr).toBe(0);

    const all = [...a.ran(), ...b.ran(), ...own].sort((x, y) => x - y);
    expect(all).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(a.ran().length).toBeGreaterThan(0);
    expect(b.ran().length).toBeGreaterThan(0);
    expect(c.ledger.units(c.scan.id, "reviewed")).toHaveLength(20);
    expect(c.ledger.units(c.scan.id, "pending")).toHaveLength(0);
    // One accepted, on-time result per batch: findings were uploaded once each.
    const uploads = c.ledger.batchFindings(c.scan.id);
    expect(uploads.map(item => item.batch).sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(uploads.every(item => !item.late)).toBe(true);
    // The coordinator handed out the shares, so the three spenders together stay inside the one budget.
    const spent = c.ledger.getScan(c.scan.id)!.spentUsd;
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(budgetUsd + 1e-9);
    const workerSpend = [doneA.last!.result!.spentUsd, doneB.last!.result!.spentUsd, served.spentUsd].reduce((x, y) => x + y, 0);
    expect(workerSpend).toBeCloseTo(spent, 6);
    expect(doneA.last!.result!.stopReason).toBe("no_pending");
  }, 60_000);

  it("stops claiming when the coordinator's budget is used up, and the total stays within one share per live lease of it", async () => {
    const budgetUsd = 0.3;
    const c = await coordinator({ batches: 12, budgetUsd });
    // Each batch overspends its share twofold (the most the coordinator accepts).
    const a = worker(c.url, c.scan.id, { JOIN_NAME: "a", JOIN_COST_FACTOR: "2" });
    const b = worker(c.url, c.scan.id, { JOIN_NAME: "b", JOIN_COST_FACTOR: "2" });
    const [doneA, doneB] = await Promise.all([a.done, b.done]);
    expect(doneA.code, doneA.stderr).toBe(0);
    expect(doneB.code, doneB.stderr).toBe(0);
    expect([doneA.last!.result!.budgetHit, doneB.last!.result!.budgetHit]).toContain(true);
    expect(c.ledger.units(c.scan.id, "pending").length).toBeGreaterThan(0);
    const spent = c.ledger.getScan(c.scan.id)!.spentUsd;
    // Two live leases at most, each able to pass its share by one share.
    const largestShare = Math.max(...[...a.lines, ...b.lines].flatMap(line => line.share !== undefined ? [line.share] : []));
    expect(spent).toBeLessThanOrEqual(budgetUsd + 2 * largestShare + 1e-9);
    expect(new Set([...a.ran(), ...b.ran()]).size).toBe(a.ran().length + b.ran().length);
  }, 60_000);

  it("re-queues the batch of a worker killed mid-batch once its lease lapses, and another worker reviews it", async () => {
    const c = await coordinator({ batches: 4, budgetUsd: 1, leaseTtlMs: 3_000 });
    const killed = worker(c.url, c.scan.id, { JOIN_NAME: "killed", JOIN_DELAY_MS: "60000" });
    const lost = await killed.started();
    killed.child.kill("SIGKILL");
    await killed.done;
    const lostUnits = c.ledger.units(c.scan.id).filter(unit => unit.batch === lost);
    expect(lostUnits.every(unit => unit.status === "claimed")).toBe(true);

    const survivor = worker(c.url, c.scan.id, { JOIN_NAME: "survivor" });
    const done = await survivor.done;
    expect(done.code, `${JSON.stringify(done.last)} ${done.stderr}`).toBe(0);
    expect(survivor.ran().sort()).toEqual([0, 1, 2, 3]);
    expect(c.ledger.units(c.scan.id, "reviewed")).toHaveLength(8);
    // The lapse is on the record as a timed-out attempt of the lost batch's units.
    for (const unit of lostUnits) expect(c.ledger.unitResults(c.scan.id, unit.unitId).map(row => row.outcome)).toContain("timeout");
    expect(c.ledger.batchFindings(c.scan.id, lost)).toHaveLength(1);
  }, 60_000);

  it("refuses a worker on a different git HEAD before it claims anything", async () => {
    const c = await coordinator({ batches: 2, budgetUsd: 1 });
    const stray = worker(c.url, c.scan.id, { JOIN_HEAD: "b".repeat(40) });
    const done = await stray.done;
    expect(done.code).toBe(2);
    expect(done.last).toMatchObject({ headMismatch: true });
    expect(done.last!.error).toMatch(/does not match scan/);
    expect(stray.ran()).toEqual([]);
    expect(c.ledger.units(c.scan.id, "claimed")).toHaveLength(0);
    expect(c.ledger.activeLeases(c.scan.id)).toHaveLength(0);
  }, 60_000);
});

/** What the coordinator's findings database holds for the scan's threads: id, fingerprint, severity and location. */
function storedFindings(c: { ledger: CoverageLedger; dbPath: string }, scanId: string) {
  const db = new osecDB(c.dbPath);
  try { return c.ledger.getScan(scanId)!.threadIds.flatMap(id => db.getFindings(id)); } finally { db.close(); }
}

/** The coordinator's report: the findings of every thread the ledger lists, merged as the batched scan merges them. */
async function coordinatorReport(c: { ledger: CoverageLedger; dbPath: string }, scanId: string) {
  const errors: string[] = [];
  const { merged } = await mergeScanFindings({ ledger: c.ledger, scan: c.ledger.getScan(scanId)!, known: new Map(), load: async id => retainedScanSnapshot(id, c.dbPath), roots: [], dedupe: true, err: text => { errors.push(text); } });
  return { merged, errors };
}

describe("findings of --join workers on other machines", () => {
  it("end up in the coordinator's report exactly once each, with severity, location and evidence", async () => {
    const c = await coordinator({ batches: 6, budgetUsd: 1 });
    // Every batch reports its own flaw, and both workers also report the same flaw in a shared helper.
    const a = worker(c.url, c.scan.id, { JOIN_NAME: "a", JOIN_SHARED: "1" });
    const b = worker(c.url, c.scan.id, { JOIN_NAME: "b", JOIN_SHARED: "1" });
    const [doneA, doneB] = await Promise.all([a.done, b.done]);
    expect(doneA.code, doneA.stderr).toBe(0);
    expect(doneB.code, doneB.stderr).toBe(0);
    expect(a.ran().length).toBeGreaterThan(0);
    expect(b.ran().length).toBeGreaterThan(0);

    // The ledger lists the coordinator's own thread per lease; the database holds 6 own flaws and the shared one once.
    const threads = c.ledger.getScan(c.scan.id)!.threadIds;
    expect(threads).toHaveLength(6);
    expect(threads.every(id => id.startsWith("join-"))).toBe(true);
    const rows = storedFindings(c, c.scan.id);
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map(row => row.fingerprint)).size).toBe(7);

    const { merged, errors } = await coordinatorReport(c, c.scan.id);
    expect(errors).toEqual([]);
    expect(merged).toHaveLength(7);
    for (let batch = 0; batch < 6; batch++) {
      const path = `src/f${batch * 2}.js`;
      const own = merged.filter(finding => finding.reviewAnnotation?.path === path);
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ severity: "high", category: "sql-injection", title: `SQL injection in ${path}`, reviewAnnotation: { path, startLine: batch + 1, endLine: batch + 2 } });
      expect(own[0]!.evidence).toMatchObject({ request: `${path}:${batch + 1}`, analysis: "The id is concatenated into the query." });
      expect(own[0]!.evidence.response).toContain("SELECT * FROM users");
    }
    const shared = merged.filter(finding => finding.reviewAnnotation?.path === "src/shared.js");
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ severity: "critical", reviewAnnotation: { path: "src/shared.js", startLine: 10 }, status: "discovered" });
  }, 60_000);

  it("refuses a malformed finding with 400 without losing the batch, and a duplicate or late result adds nothing", async () => {
    // The lease must outlive the four refused results on a slow runner (Windows took over a second), and still lapse below.
    const c = await coordinator({ batches: 2, budgetUsd: 1, leaseTtlMs: 3000 });
    const client = new LedgerHttpClient({ url: c.url, token: TOKEN, scanId: c.scan.id });
    const record = (file: string, line: number) => ({ id: `f-${file}`, templateId: "source-review", title: `SQL injection in ${file}`, description: "Input reaches a query.", severity: "high" as const, category: "sql-injection" as const, file, line, evidence: { request: `${file}:${line}`, response: "db.query(sql + id)" } });

    const first = (await client.claim({ gitHead: HEAD })).claim!;
    const unitIds = first.units.map(unit => unit.unitId);
    const sent = { leaseId: first.leaseId, reviewed: true, costUsd: 0.01, threadId: "remote-thread-0", unitIds };
    for (const bad of [{ ...record("src/a.js", 3), severity: "urgent" }, { ...record("src/a.js", 3), file: "../../etc/passwd" }, { ...record("src/a.js", 3), line: 0 }, "not a finding"]) {
      const error = await client.result(first.batch, { ...sent, findings: [record("src/ok.js", 1), bad] as never }).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(LedgerHttpError);
      expect((error as LedgerHttpError).status).toBe(400);
    }
    // Nothing was recorded: the lease is still live, so the corrected result completes the batch.
    expect(c.ledger.units(c.scan.id).filter(unit => unit.batch === first.batch).every(unit => unit.status === "claimed")).toBe(true);
    expect(c.ledger.batchFindings(c.scan.id)).toHaveLength(0);
    expect(await client.result(first.batch, { ...sent, findings: [record("src/a.js", 3)] })).toEqual({ accepted: "complete", unitsMarkedReviewed: true });
    expect(storedFindings(c, c.scan.id)).toHaveLength(1);
    // The same result again is a duplicate.
    const again = await client.result(first.batch, { ...sent, findings: [record("src/a.js", 3), record("src/b.js", 4)] }).then(() => undefined, (e: unknown) => e);
    expect((again as LedgerHttpError).status).toBe(409);
    expect(storedFindings(c, c.scan.id)).toHaveLength(1);

    // A lease lapses, another worker reviews its batch, then the first result arrives late: no findings are added.
    const slow = (await client.claim({ gitHead: HEAD })).claim!;
    await new Promise(done => setTimeout(done, 3200));
    const fast = (await client.claim({ gitHead: HEAD })).claim!;
    expect(fast.batch).toBe(slow.batch);
    const fastUnits = fast.units.map(unit => unit.unitId);
    expect(await client.result(fast.batch, { leaseId: fast.leaseId, reviewed: true, costUsd: 0.01, threadId: "remote-thread-1", unitIds: fastUnits, findings: [record("src/c.js", 5)] })).toEqual({ accepted: "complete", unitsMarkedReviewed: true });
    expect(storedFindings(c, c.scan.id)).toHaveLength(2);
    expect(await client.result(slow.batch, { leaseId: slow.leaseId, reviewed: true, costUsd: 0.01, threadId: "remote-thread-1-late", unitIds: fastUnits, findings: [record("src/c.js", 5), record("src/d.js", 6)] })).toEqual({ accepted: "late", unitsMarkedReviewed: false });
    expect(storedFindings(c, c.scan.id).map(row => row.reviewAnnotation)).toHaveLength(2);

    const { merged, errors } = await coordinatorReport(c, c.scan.id);
    expect(errors).toEqual([]);
    expect(merged.map(finding => `${finding.reviewAnnotation?.path}:${finding.reviewAnnotation?.startLine}`).sort()).toEqual(["src/a.js:3", "src/c.js:5"]);
  }, 30_000);
});

describe("joinLedger shared rate-limit pause", () => {
  it("waits when the coordinator refuses claims with rate_limited, then continues", async () => {
    const units = [{ unitId: "u0", kind: "exec", path: "a.js", startLine: 1, batch: 0, status: "pending" as const, updatedAt: "" }];
    let claims = 0;
    let slept = 0;
    const client = {
      claim: async () => {
        claims++;
        if (claims === 1) return { claim: null, reason: "rate_limited" as const, retryAfterMs: 1_500 };
        if (claims === 2) return { claim: { batch: 0, leaseId: "l1", expiresAtMs: 0, budgetShareUsd: 0.1, units: [...units] } };
        return { claim: null, reason: "no_pending" as const };
      },
      renew: async () => undefined,
      result: async () => ({ accepted: "complete", unitsMarkedReviewed: true }),
    };
    const outcome = await joinLedger({
      client, gitHead: HEAD, sleep: async ms => { slept += ms; },
      run: async () => ({ reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: 0.05, threadId: "t" }),
    });
    expect(slept).toBeGreaterThanOrEqual(1_500);
    expect(outcome.batches).toEqual([expect.objectContaining({ batch: 0, reviewed: true })]);
    expect(outcome.stopReason).toBe("no_pending");
  });
});

describe("the --join client", () => {
  it("accepts https and loopback http only, without credentials", () => {
    expect(coordinatorUrl("https://scan.example.internal").host).toBe("scan.example.internal");
    expect(coordinatorUrl("http://127.0.0.1:4000").port).toBe("4000");
    expect(() => coordinatorUrl("http://10.0.0.5:4000")).toThrow("plain HTTP");
    expect(coordinatorUrl("http://10.0.0.5:4000", true).hostname).toBe("10.0.0.5");
    expect(() => coordinatorUrl("https://user:pw@scan.example")).toThrow("credentials");
    expect(() => coordinatorUrl("ftp://scan.example")).toThrow("https://");
  });

  it("refuses unit paths that leave the worker's folder", () => {
    expect(parseClaimUnits([{ unitId: "a", kind: "other", path: "src/a.js", files: ["src/b.js"] }], 0)[0]).toMatchObject({ unitId: "a", files: ["src/b.js"] });
    for (const path of ["../etc/passwd", "/etc/passwd", "src/../../x", "C:/x"]) expect(() => parseClaimUnits([{ unitId: "a", kind: "other", path }], 0)).toThrow("outside the folder");
    expect(() => parseClaimUnits([{ unitId: "a", kind: "other", path: "a.js", files: ["../b"] }], 0)).toThrow("outside the folder");
  });

  it("sends the token as a bearer, so a server-mode or team-mode coordinator takes its engine token", async () => {
    const seen: Array<Record<string, string>> = [];
    const fake = new LedgerHttpClient({ url: "http://127.0.0.1:1", token: "engine-token", scanId: "scan-1", fetch: async (_url, init) => { seen.push(init?.headers as Record<string, string>); return new Response(JSON.stringify({ claim: null, reason: "drained" }), { status: 200 }); } });
    await fake.claim({ gitHead: HEAD });
    expect(seen[0]).toMatchObject({ Authorization: "Bearer engine-token" });
    expect(seen[0]).not.toHaveProperty("X-0-Control-Token");
    const c = await coordinator({ batches: 1, budgetUsd: 1, engineBearer: "engine-token" });
    const client = new LedgerHttpClient({ url: c.url, token: "engine-token", scanId: c.scan.id });
    expect((await client.claim({ gitHead: HEAD })).claim).toMatchObject({ batch: 0 });
  });

  it("names a refused token and never echoes it", async () => {
    const c = await coordinator({ batches: 1, budgetUsd: 1 });
    const client = new LedgerHttpClient({ url: c.url, token: "wrong-token", scanId: c.scan.id });
    const error = await client.claim({ gitHead: HEAD }).then((): Error => new Error("no error"), (e: unknown) => e as Error);
    expect(error.message).toMatch(/refused the token \(403\)/);
    expect(error.message).not.toContain("wrong-token");
  });

  it("parks a batch that failed for good at once and does not take it again", async () => {
    const c = await coordinator({ batches: 2, budgetUsd: 1 });
    const client = new LedgerHttpClient({ url: c.url, token: TOKEN, scanId: c.scan.id });
    const ran: number[] = [];
    const result = await joinLedger({
      client, gitHead: HEAD, pollMs: 10, sleep: ms => new Promise(done => setTimeout(done, Math.min(ms, 10))),
      run: async batch => {
        ran.push(batch.index);
        if (batch.index === 0) return { reviewed: false, budgetExhausted: false, timedOut: false, failed: true, costUsd: 0.01, threadId: "t0", error: "401", failure: { cause: "provider_auth", transient: false, message: "The provider refused the key" } };
        return { reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: 0.01, threadId: "t1" };
      },
    });
    expect(ran).toEqual([0, 1]);
    expect(result.batches.map(item => [item.batch, item.reviewed])).toEqual([[0, false], [1, true]]);
    expect(c.ledger.units(c.scan.id, "failed").map(unit => unit.batch)).toEqual([0, 0]);
    expect(c.ledger.units(c.scan.id, "reviewed").map(unit => unit.batch)).toEqual([1, 1]);
  });

  it("gives up on a coordinator that keeps failing, but not on a refused HEAD", async () => {
    let calls = 0;
    const down = { claim: async () => { calls++; throw new Error("connect ECONNREFUSED"); }, renew: async () => undefined, result: async () => ({ accepted: "complete", unitsMarkedReviewed: true }) };
    await expect(joinLedger({ client: down, gitHead: HEAD, sleep: async () => undefined, maxCoordinatorErrors: 3, run: async () => { throw new Error("never"); } })).rejects.toThrow("ECONNREFUSED");
    expect(calls).toBe(3);
    const refused = { ...down, claim: async () => { throw new HeadMismatchError("Worker git HEAD b does not match scan a."); } };
    await expect(joinLedger({ client: refused, gitHead: HEAD, sleep: async () => undefined, run: async () => { throw new Error("never"); } })).rejects.toBeInstanceOf(HeadMismatchError);
  });

  const units = [{ unitId: "u0", kind: "other", path: "a.js", batch: 0, status: "claimed", updatedAt: "" }] as const;
  const okRun = async (): Promise<BatchOutcome> => ({ reviewed: true, budgetExhausted: false, timedOut: false, failed: false, costUsd: 0.01, threadId: "t" });

  it("stops renewing a lease the coordinator says is gone, and still sends the result", async () => {
    let renewals = 0;
    let claims = 0;
    const results: string[] = [];
    const client = {
      claim: async () => (claims++ === 0 ? { claim: { batch: 0, leaseId: "l1", expiresAtMs: 0, budgetShareUsd: 0.1, units: [...units] } } : { claim: null, reason: "no_pending" as const }),
      renew: async () => { renewals++; throw new LedgerHttpError("Lease not found.", 404); },
      result: async (_batch: number, body: { leaseId: string; unitIds?: readonly string[] }) => { results.push(`${body.leaseId}:${body.unitIds?.join(",")}`); return { accepted: "late", unitsMarkedReviewed: false }; },
    };
    const outcome = await joinLedger({ client, gitHead: HEAD, renewEveryMs: 10, run: async () => { await new Promise(done => setTimeout(done, 80)); return okRun(); } });
    expect(renewals).toBe(1);
    expect(results).toEqual(["l1:u0"]);
    expect(outcome.batches[0]).toMatchObject({ accepted: "late" });
  });

  it("counts a result once when its answer was lost and the resend finds it already completed", async () => {
    let claims = 0;
    let sends = 0;
    const client = {
      claim: async () => (claims++ === 0 ? { claim: { batch: 0, leaseId: "l1", expiresAtMs: 0, budgetShareUsd: 0.1, units: [...units] } } : { claim: null, reason: "no_pending" as const }),
      renew: async () => undefined,
      result: async () => {
        if (sends++ === 0) throw new LedgerHttpError("Could not reach the coordinator (socket hang up).");
        throw new LedgerHttpError("The coordinator answered 409: Lease already completed; duplicate result ignored.", 409);
      },
    };
    const outcome = await joinLedger({ client, gitHead: HEAD, sleep: async () => undefined, run: okRun });
    expect(sends).toBe(2);
    expect(outcome.batches).toEqual([{ batch: 0, reviewed: true, costUsd: 0.01, accepted: "complete" }]);
  });
});
