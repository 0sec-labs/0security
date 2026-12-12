import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planBatchedScan } from "../../scan-batched.js";
import { runScan, type ScanDeps } from "../scan.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-batched-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

/** A folder with `routes` Express files, one route each, and one helper file no matcher hits. */
function app(routes: number): string {
  const dir = temp();
  mkdirSync(join(dir, "routes"));
  for (let i = 0; i < routes; i++) writeFileSync(join(dir, "routes", `r${String(i).padStart(2, "0")}.js`), `app.get('/r${i}', (req, res) => res.send('${i}'));\n`);
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "util.js"), "exports.noop = () => {};\n");
  return dir;
}

const finding = (id: string) => ({ id, templateId: "manual", title: `bug ${id}`, description: "d", severity: "high", category: "code-injection", status: "discovered", timestamp: 1, evidence: { request: "r", response: "s" }, reviewAnnotation: { path: `routes/${id}.js`, startLine: 1 } });
const storedReport = (findings: unknown[]) => ({ target: "", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings, warnings: [] });

/** The helper rows (workers=summary) thread N reports; a test sets it. */
let workersFor: (n: number) => unknown[] = () => [];
afterEach(() => { workersFor = () => []; });

interface Harness { deps: ScanDeps; out: string[]; err: string[]; messages: string[]; created: string[]; loaded: string[] }
/** `behaviour(threadNumber)` says how thread N ends: normally, at its cost ceiling, or failed. */
function harness(dbPath: string, behaviour: (n: number) => "ok" | "ceiling" | "failed" | `error:${string}` = () => "ok", head: () => string | undefined = () => "abc1234567", start = 0): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const messages: string[] = [];
  const created: string[] = [];
  const loaded: string[] = [];
  let counter = start;
  const client = {
    request: vi.fn(async (method: string, path: string, body?: { text?: string }) => {
      if (method === "POST" && path === "/api/console/sessions") { const id = `t${++counter}`; created.push(id); return { session: { id } }; }
      if (method === "POST" && path.endsWith("/messages")) { messages.push(String(body?.text)); return {}; }
      if (method === "GET") {
        const n = Number(/sessions\/t(\d+)/.exec(path)?.[1]);
        const how = behaviour(n);
        const failed = how === "failed" || how.startsWith("error:");
        return { snapshot: { session: { id: `t${n}`, status: failed ? "failed" : "ready", ...(how === "ceiling" ? { costCeilingExceeded: true, costCeilingUsd: 0.1 } : {}) }, ...(how.startsWith("error:") ? { lastOutcome: { error: how.slice(6) } } : {}), usage: { costUsd: 0.1 }, workers: workersFor(n), messages: [{ role: "assistant", content: [{ type: "text", text: `Covered thread ${n}.` }] }] } };
      }
      return {};
    }),
    dispose: vi.fn(),
  };
  const deps: ScanDeps = {
    open: async () => client as never, out: bytes => out.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)), err: text => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
    writeBytes: vi.fn(), loadReport: vi.fn(async (_client, id: string) => { loaded.push(id); return storedReport([finding(`r0${id.slice(1)}`)]) as never; }),
    startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []), clone: vi.fn(),
    gitHead: async () => head(),
  };
  void dbPath;
  return { deps, out, err, messages, created, loaded };
}
const opts = (dbPath: string, extra: Record<string, unknown> = {}) => ({ budget: "5", format: "json", timeout: "60", skill: "scan", passes: "1", dbPath, coverageRounds: "0", ...extra }) as never;
const report = (h: Harness) => JSON.parse(h.out.join(""));

describe("batched scan", () => {
  it("plans a deleted manifest file once alongside surviving files", async () => {
    const { CoverageLedger } = await import("@0/engine/storage");
    const folder = temp();
    const paths = ["retired.ts", "current.ts"];
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    writeFileSync(join(folder, "current.ts"), "export const current = true;\n");
    const dbPath = join(temp(), "db.sqlite");
    const setup = await planBatchedScan({
      folder, label: folder, mode: "on", batchSize: 1, budgetUsd: 1, passes: 1, singleThread: false,
      pinnedSource: true, pinnedBase: base, pinnedManifestPaths: paths,
      pinnedManifestSizes: new Map(paths.map(path => [path, 30])), pinnedDeletedPaths: ["retired.ts"], scope: paths,
      dbPath, openLedger: db => new CoverageLedger(db), gitHead: async () => head, err: () => {},
    });
    try {
      expect(setup?.scan).toMatchObject({ gitHead: head, gitBase: base, executionMode: "pinned-source" });
      expect(setup?.batches.flatMap(batch => batch.units.flatMap(unit => unit.files ?? [unit.path])).sort())
        .toEqual(["current.ts", "retired.ts"]);
    } finally { setup?.ledger.close(); }
  });

  it("stays one thread for a small folder, with no coverage claim", async () => {
    const dir = app(3);
    const h = harness(join(temp(), "db.sqlite"));
    await runScan(dir, opts(join(temp(), "db.sqlite")), h.deps);
    expect(h.created).toHaveLength(1);
    expect(report(h).coverage).toBeUndefined();
    expect(h.messages[0]).not.toContain("<batch-units>");
  });

  it("keeps one thread with --batches off however large the folder is", async () => {
    const dir = app(30);
    const h = harness("x");
    await runScan(dir, opts(join(temp(), "db.sqlite"), { batches: "off" }), h.deps);
    expect(h.created).toHaveLength(1);
    expect(report(h).coverage).toBeUndefined();
  });

  it("splits a large folder into batches, reviews them all and reports complete coverage", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db), h.deps);
    // 20 routes at 8 per batch is 3 batches, then one for the group of other files.
    expect(h.created).toHaveLength(4);
    expect(h.messages[0]).toContain("batch 1 of 4");
    expect(h.messages[0]).toContain("<batch-units>");
    expect(h.messages[0]).toContain("routes/r00.js:1 GET /r0");
    expect(h.messages[3]).toContain("lib/util.js");
    const json = report(h);
    expect(json.status).toBe("complete");
    expect(json.coverage).toMatchObject({ complete: true, statement: "reviewed 20 of 20 entry points; 1 of 1 groups of other files reviewed", entryPoints: { total: 20, reviewed: 20, pending: 0 }, batches: { total: 4, reviewed: 4, pending: 0 } });
    expect(json.threadIds).toEqual(["t1", "t2", "t3", "t4"]);
    expect(json.databaseIntegrity).toEqual({ ok: true, check: "quick_check" });
    expect(json.counts.total).toBe(4);
    expect(json.findings.every((item: Record<string, unknown>) => item["foundInPasses"] === undefined)).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("pools the budget: a batch may use what is left up to a ceiling, not an even slice", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { budget: "2" }), h.deps);
    expect(h.err.some(line => /batch 1 of 4, budget \$1\)/.test(line))).toBe(true);
    expect(h.err.some(line => /batch 4 of 4, budget \$1\)/.test(line))).toBe(true);
  });

  it("leaves units pending when a batch stops at its ceiling, says that and not the budget, and exits 3", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json.status).toBe("ceiling_stop");
    expect(json.coverage.complete).toBe(false);
    expect(json.coverage.statement).toBe("reviewed 12 of 20 entry points; 8 not reached (batch ceiling); 1 of 1 groups of other files reviewed");
    expect(json.coverage.batches).toMatchObject({ total: 4, reviewed: 3, pending: 1 });
    expect(json.coverage.notReviewed).toEqual([{ batch: 2, units: 8, reason: "batch ceiling" }]);
    expect(json.coverage.budget).toMatchObject({ batchCeilingUsd: 2.5 });
    expect(json.budgetUsd).toBe(5);
    expect(json.coverage.budget.runSpentUsd).toBeCloseTo(0.4, 5);
    expect(json.coverage.budget.perBatch).toHaveLength(4);
    expect(json.coverage.budget.perBatch[1]).toMatchObject({ batch: 2, ceilingHit: true });
    expect(json.coverage.entryPoints).toMatchObject({ reviewed: 12, pending: 8 });
    expect(json.coverage.pendingUnits).toHaveLength(8);
    expect(json.summary).toMatch(/^Coverage: reviewed 12 of 20 entry points; 8 not reached/);
    expect(process.exitCode).toBe(3);
    const stderr = h.err.join("\n");
    expect(stderr).toMatch(/3 of 4 batches reviewed\. Stopped because of batch 2 reaching the per-batch ceiling of \$2\.5; the budget was not used up \(\$0\.4 of \$5 spent\); 8 of 20 entry points not reached\./);
    expect(stderr).not.toMatch(/Stopped by the \$5 budget/);
    // The last line of a partial scan is the exact next command, alone.
    expect(stderr.trim().split("\n").at(-1)).toBe(json.coverage.resume);
    expect(json.coverage.resume).toMatch(/^0security scan \S+ --resume scan-\S+ --batch-ceiling 5$/);
    expect(json.coverage.stopStatus).toBe("ceiling_stop");
    expect(stderr).toMatch(/Continue with: 0security scan \S+ --resume scan-\S+/);
    expect(stderr).toContain(`Continue with: ${json.coverage.resume}`);
    expect(json.coverage.stoppedBy).toMatch(/^batch 2 reaching the per-batch ceiling/);
    expect(json.failure.cause).toBe("batch_ceiling");
  });

  it("says the review is partial in markdown and sarif, never that the target passed", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    for (const format of ["md", "sarif"]) {
      const h = harness(db, n => (n === 2 ? "ceiling" : "ok"));
      h.deps.loadReport = vi.fn(async () => storedReport([]) as never);
      await runScan(dir, opts(db, { format }), h.deps);
      const text = h.out.join("");
      if (format === "md") {
        expect(text).toContain("## Coverage");
        expect(text).toContain("reviewed 12 of 20 entry points; 8 not reached (batch ceiling)");
        expect(text).not.toContain("The target passed all tests");
        expect(text).not.toContain("No Findings");
      } else expect(JSON.parse(text).runs[0].properties.coverage).toMatchObject({ complete: false, entryPoints: { pending: 8 } });
      process.exitCode = undefined;
    }
  });

  it("resumes: only the pending units run, findings of the earlier threads are kept, and coverage completes", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const first = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), first.deps);
    const scanId = report(first).coverage.scanId as string;
    process.exitCode = undefined;

    const second = harness(db, () => "ok", () => "abc1234567", 10);
    await runScan(dir, opts(db, { resume: "latest" }), second.deps);
    expect(second.created).toHaveLength(1);
    const prompt = second.messages[0]!;
    // Batch 2 of the scan keeps its own number and the scan total in the thread's prompt; it is not renumbered from 1.
    expect(prompt).toContain("batch 2 of 4");
    expect(prompt).toContain("routes/r08.js:1");
    expect(prompt).not.toContain("routes/r00.js");
    const json = report(second);
    expect(json.coverage).toMatchObject({ scanId, complete: true, entryPoints: { reviewed: 20, pending: 0 } });
    expect(json.status).toBe("complete");
    // The earlier threads' findings are read back, plus the new thread's.
    expect(second.loaded).toEqual(expect.arrayContaining(["t1", "t3", "t4", "t11"]));
    expect(json.counts.total).toBe(5);
    expect(process.exitCode).toBeUndefined();
  });

  it("resume reviews only the unreviewed batches, charges only the new work, and says N of M batches reviewed", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const first = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), first.deps);
    const scanId = report(first).coverage.scanId as string;
    expect(report(first).coverage.budget.runSpentUsd).toBeCloseTo(0.4, 5);
    process.exitCode = undefined;
    const second = harness(db, () => "ok", () => "abc1234567", 10);
    await runScan(dir, opts(db, { resume: scanId }), second.deps);
    const json = report(second);
    // One thread for the one pending batch; the three reviewed batches are not run again.
    expect(second.created).toEqual(["t11"]);
    expect(second.messages).toHaveLength(1);
    expect(json.coverage.budget.runSpentUsd).toBeCloseTo(0.1, 5);
    expect(json.coverage.batches).toMatchObject({ total: 4, reviewed: 4, pending: 0 });
    expect(json.coverage.notReviewed).toBeUndefined();
    expect(second.err.join("\n")).toMatch(/Spent \$0\.1 of the \$5 budget of this command \(\$4\.9 left in it; --budget is for one command, not the whole scan\); \$0\.5 in all runs of this scan \(\$0\.4 in earlier runs\); 4 of 4 batches reviewed; took \d+ s\.$/m);
    expect(process.exitCode).toBeUndefined();
    // The ledger's total over both runs is the sum of what each thread cost, not a second charge for the reviewed ones.
    const ledger = new (await import("@0/engine/storage")).CoverageLedger(db);
    try { expect(ledger.getScan(scanId)!.spentUsd).toBeCloseTo(0.5, 5); } finally { ledger.close(); }
  });

  it("refuses --other-group-size with --resume: a resume keeps the groups the scan was planned with", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const first = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db, { otherGroupSize: "40" }), first.deps);
    process.exitCode = undefined;
    const second = harness(db);
    await runScan(dir, opts(db, { resume: "latest", otherGroupSize: "10" }), second.deps);
    expect(second.err.join("\n")).toMatch(/--other-group-size applies to a new scan/);
    expect(second.created).toEqual([]);
    process.exitCode = undefined;
  });

  it("resumes from the id of a batch thread as well as from the scan id, and an unknown id lists the valid ones", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const first = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), first.deps);
    const json = report(first);
    process.exitCode = undefined;
    const second = harness(db, () => "ok", () => "abc1234567", 10);
    await runScan(dir, opts(db, { resume: "t1" }), second.deps);
    expect(report(second).coverage).toMatchObject({ scanId: json.coverage.scanId, complete: true });
    process.exitCode = undefined;
    const bad = harness(db);
    await runScan(dir, opts(db, { resume: "scan-nope" }), bad.deps);
    expect(bad.err.join("\n")).toContain(`known: ${json.coverage.scanId}`);
    process.exitCode = undefined;
  });

  it("carries the same cost members as a single-thread scan: cost, tokens, model, batches reviewed of total, partial, budget and spend", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json).toMatchObject({ partial: true, budgetUsd: expect.any(Number), spentUsd: expect.any(Number), model: expect.any(String), batches: { reviewed: expect.any(Number), total: expect.any(Number) } });
    expect(json.batches.reviewed).toBeLessThan(json.batches.total);
    expect("costUsd" in json).toBe(true);
    expect(json.usage.costUsd).toEqual(expect.any(Number));
    expect(Object.keys(json.usage).sort()).toEqual(["costComplete", "costUsd", "inputTokens", "outputTokens", "threads", "tokensComplete", "totalTokens"]);
    process.exitCode = undefined;
  });

  it("refuses to resume when the git HEAD changed, and continues with --force", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    await runScan(dir, opts(db), harness(db, n => (n === 2 ? "ceiling" : "ok")).deps);
    process.exitCode = undefined;
    const refused = harness(db, () => "ok", () => "fffffff000");
    await runScan(dir, opts(db, { resume: "latest" }), refused.deps);
    expect(refused.err.join("\n")).toMatch(/git HEAD of .* changed since scan scan-.*--force/);
    expect(refused.created).toHaveLength(0);
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    const forced = harness(db, () => "ok", () => "fffffff000");
    await runScan(dir, opts(db, { resume: "latest", force: true }), forced.deps);
    expect(forced.created).toHaveLength(1);
    expect(forced.err.join("\n")).toMatch(/warning: continuing scan/);
  });

  it("stops starting batches when the budget is spent and leaves the rest pending", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    // Each thread reports $0.10; a $0.20 budget leaves room for two batches, then the scan stops.
    await runScan(dir, opts(db, { budget: "0.2" }), h.deps);
    const json = report(h);
    expect(h.created.length).toBeLessThan(4);
    expect(json.coverage.complete).toBe(false);
    expect(json.status).toBe("budget_exhausted");
    expect(json.coverage.notReached).toMatchObject({ budget: expect.any(Number) });
    expect(process.exitCode).toBe(3);
  });

  it("when the pool runs dry, says the budget stopped it with what was spent, and the first batches are the high-priority ones", async () => {
    const dir = app(20);
    mkdirSync(join(dir, "auth"));
    writeFileSync(join(dir, "auth", "login.js"), "app.post('/login', (req, res) => res.send('ok'));\n");
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { budget: "0.25" }), h.deps);
    const json = report(h);
    expect(json.coverage.stoppedBy).toMatch(/^the \$0\.25 budget \(\$0\.\d+ spent/);
    expect(json.coverage.budget.runSpentUsd).toBeGreaterThan(0.1);
    expect(h.messages[0]).toContain("auth/login.js");
    expect(h.err.join("\n")).toMatch(/batches reviewed.*\. Stopped because of the \$0\.25 budget/);
    expect(process.exitCode).toBe(3);
  });

  it("runs a scan at a concurrency above the old limit of 3, and ZERO_SCAN_MAX_CONCURRENCY moves the limit up to 16 and no further", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const eight = harness(db);
    await runScan(dir, opts(db, { concurrency: "8" }), eight.deps);
    expect(report(eight).coverage.complete).toBe(true);

    const nine = harness(db);
    await runScan(dir, opts(db, { concurrency: "9" }), nine.deps);
    expect(nine.err.join("\n")).toMatch(/--concurrency must be a whole number from 1 to 8/);
    process.exitCode = undefined;

    vi.stubEnv("ZERO_SCAN_MAX_CONCURRENCY", "16");
    try {
      const sixteen = harness(db);
      await runScan(dir, opts(db, { concurrency: "16" }), sixteen.deps);
      expect(report(sixteen).coverage.complete).toBe(true);
      const seventeen = harness(db);
      await runScan(dir, opts(db, { concurrency: "17" }), seventeen.deps);
      expect(seventeen.err.join("\n")).toMatch(/--concurrency must be a whole number from 1 to 16\./);
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects bad batch options and resume on nothing", async () => {
    const dir = app(2);
    const db = join(temp(), "db.sqlite");
    for (const [extra, message] of [[{ batches: "sometimes" }, /--batches must be/], [{ batchSize: "0" }, /--batch-size/], [{ concurrency: "17" }, /--concurrency must be a whole number from 1 to 8; set ZERO_SCAN_MAX_CONCURRENCY/], [{ batches: "on", passes: "2" }, /--passes cannot/], [{ force: true }, /--force only applies/], [{ resume: "latest", diff: "main" }, /No batched scan .* to resume/], [{ workers: "0" }, /--workers must be a whole number from 1 to 16/], [{ workers: "17" }, /--workers must be a whole number from 1 to 16/], [{ workers: "abc" }, /--workers must be a whole number/], [{ serveLedger: true, batches: "off" }, /--serve-ledger and --workers need a batched scan/], [{ workers: "2", passes: "2" }, /--serve-ledger and --workers cannot be combined with --passes/]] as const) {
      const h = harness(db);
      await runScan(dir, opts(db, extra), h.deps);
      expect(h.err.join("\n")).toMatch(message);
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;
    }
    const none = harness(db);
    await runScan(dir, opts(db, { resume: "latest" }), none.deps);
    expect(none.err.join("\n")).toMatch(/No batched scan of .* to resume/);
  });

  it("drains a batched scan through the ledger coordinator with --workers", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { workers: "3", serveLedger: true }), h.deps);
    expect(h.err.join("\n")).toMatch(/serving the ledger with 3 workers/);
    expect(h.created.length).toBeGreaterThan(1);
    const json = report(h);
    expect(json.coverage.complete).toBe(true);
    expect(json.status).toBe("complete");
  });

  it("keeps the default path when --workers is absent", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db), h.deps);
    expect(h.err.join("\n")).not.toMatch(/serving the ledger/);
    expect(report(h).coverage.complete).toBe(true);
  });

  it("with --workers 2, stores batch findings in the ledger and matches the inline report findings", async () => {
    const { CoverageLedger } = await import("@0/engine/storage");
    const dir = app(20);
    const inlineDb = join(temp(), "inline.sqlite");
    const serveDb = join(temp(), "serve.sqlite");
    const inline = harness(inlineDb);
    const serve = harness(serveDb);
    await runScan(dir, opts(inlineDb), inline.deps);
    await runScan(dir, opts(serveDb, { workers: "2", serveLedger: true }), serve.deps);
    const inlineReport = report(inline);
    const serveReport = report(serve);
    expect(serve.err.join("\n")).toMatch(/serving the ledger with 2 workers/);
    expect(serveReport.coverage.complete).toBe(true);
    expect(serveReport.findings.map((item: { id: string }) => item.id).sort()).toEqual(
      inlineReport.findings.map((item: { id: string }) => item.id).sort(),
    );
    expect(serveReport.counts.total).toBe(inlineReport.counts.total);
    const ledger = new CoverageLedger(serveDb);
    try {
      const scanId = serveReport.coverage.scanId as string;
      const uploaded = ledger.batchFindings(scanId);
      expect(uploaded.length).toBeGreaterThan(0);
      const ids = uploaded.flatMap(row => (row.findings as Array<{ id?: string }>).map(item => item.id).filter(Boolean) as string[]);
      expect(ids.sort()).toEqual(serveReport.findings.map((item: { id: string }) => item.id).sort());
    } finally { ledger.close(); }
  });

  it("exits 0 with --allow-partial, still says partial, and exits 1 by --fail-on", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db, { allowPartial: true }), h.deps);
    const json = report(h);
    expect(process.exitCode).toBeUndefined();
    expect(json.status).toBe("partial");
    expect(json.coverage).toMatchObject({ complete: false, entryPoints: { pending: 8 } });
    expect(json.coverage.resume).toMatch(/^0security scan \S+ --resume scan-/);
    expect(h.err.join("\n")).toMatch(/8 of 20 entry points not reached/);
    process.exitCode = undefined;
    const strict = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db, { allowPartial: true, failOn: "high" }), strict.deps);
    expect(process.exitCode).toBe(1);
  });

  it("resumes the pending batches under their own numbers, so the count of batches left and the batch labels agree (no 23 against 24)", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const first = harness(db, n => (n === 2 || n === 3 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), first.deps);
    process.exitCode = undefined;
    const second = harness(db, () => "ok", () => "abc1234567", 10);
    await runScan(dir, opts(db, { resume: "latest" }), second.deps);
    const log = second.err.join("\n");
    expect(log).toContain("2 batches to run in this run (of 4 in the scan)");
    expect(log).toMatch(/\(batch 2 of 4, budget/);
    expect(log).toMatch(/\(batch 3 of 4, budget/);
    expect(log).toContain("batch 2 of 4: reviewed");
    expect(log).toContain("batch 3 of 4: reviewed");
    expect(log).not.toMatch(/this run of the resumed scan|batch \d+ of 2\b/);
    expect(report(second).coverage.batches).toMatchObject({ total: 4, reviewed: 4, pending: 0 });
    process.exitCode = undefined;
  });

  it("cancels the thread of a batch that stopped at its ceiling or failed, so its helper threads do not run on after the batch is closed", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 1 ? "ceiling" : n === 2 ? "failed" : "ok"));
    const posts: string[] = [];
    const open = h.deps.open;
    h.deps.open = async (...args: Parameters<typeof open>) => { const client = await open(...args); const request = client.request.bind(client); client.request = (async (method: string, path: string, body?: unknown) => { if (method === "POST") posts.push(path); return request(method, path, body as never); }) as typeof client.request; return client; };
    await runScan(dir, opts(db, { retries: "0" }), h.deps);
    expect(posts).toContain("/api/console/sessions/t1/cancel");
    expect(posts).toContain("/api/console/sessions/t2/cancel");
    expect(posts.filter(path => path.endsWith("/cancel"))).toHaveLength(2);
    process.exitCode = undefined;
  });

  it("names the cause of a budget stop as the budget, not as the dropped connection of a batch that also failed", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 1 ? "error:OpenAI transport failure [UND_ERR_SOCKET]: The connection closed before a complete response was received" : "ok"));
    await runScan(dir, opts(db, { budget: "0.25", retries: "0" }), h.deps);
    const json = report(h);
    expect(json.status).toBe("budget_exhausted");
    expect(json.failure?.cause).toBe("budget");
    // The drop is still reported, as a failed batch, not as the stop's cause.
    expect(json.coverage.failures).toEqual([expect.objectContaining({ batch: 1, cause: "provider_connection" })]);
    expect(h.err.join("\n")).not.toMatch(/scan (stopped early|failed): The model provider dropped/);
    process.exitCode = undefined;
  });

  it("names the reason in the hint when a batch fails, and puts the hint in the markdown report", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "failed" : "ok"));
    h.deps.loadReport = vi.fn(async () => storedReport([]) as never);
    await runScan(dir, opts(db, { format: "md" }), h.deps);
    expect(h.err.join("\n")).toMatch(/Stopped early, not everything was reached: a failed batch/);
    expect(h.out.join("")).toMatch(/Continue with: 0security scan \S+ --resume scan-/);
    expect(process.exitCode).toBe(3);
  });

  it("quotes a folder with a space in the resume command", async () => {
    const dir = join(temp(), "my app");
    mkdirSync(join(dir, "routes"), { recursive: true });
    for (let i = 0; i < 20; i++) writeFileSync(join(dir, "routes", `r${i}.js`), `app.get('/r${i}', (req, res) => res.send('${i}'));\n`);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(db), h.deps);
    expect(report(h).coverage.resume).toMatch(/^0security scan '.*my app' --resume scan-/);
  });

  it("shards a multi-module Java folder: no batch mixes modules, the plan shows the map, and resume continues the unreached module", async () => {
    const dir = temp();
    for (const mod of ["core", "web"]) {
      mkdirSync(join(dir, mod, "src", "main", "java", "org", "ex"), { recursive: true });
      writeFileSync(join(dir, mod, "pom.xml"), "<project/>\n");
      for (let i = 0; i < 5; i++) writeFileSync(join(dir, mod, "src", "main", "java", "org", "ex", `C${i}.java`), `@RestController\nclass C${i} {\n  @GetMapping("/${mod}${i}")\n  String a() { return ""; }\n}\n`);
    }
    const db = join(temp(), "db.sqlite");
    const planned = harness(db);
    await runScan(dir, opts(db, { plan: true }), planned.deps);
    const plan = JSON.parse(planned.out.join(""));
    expect(plan.batchCount).toBe(4); // Each module has a route batch and a Maven descriptor batch.
    expect(plan.modules.map((row: { module: string; batches: number }) => [row.module, row.batches])).toEqual([["core", 2], ["web", 2]]);
    const text = harness(db);
    await runScan(dir, opts(db, { plan: true, format: "md" }), text.deps);
    expect(text.out.join("")).toMatch(/Modules: 2/);

    const first = harness(db, n => (n === 1 ? "ceiling" : "ok"));
    await runScan(dir, opts(db, { batches: "on" }), first.deps);
    expect(first.messages[0]).toContain("build module core");
    expect(first.messages[0]).not.toContain("web/src");
    expect(first.messages[1]).toContain("build module web");
    expect(first.messages[1]).not.toContain("core/src");
    for (const module of ["core", "web"]) {
      const descriptorBatch = first.messages.find(message => message.includes(`${module}/pom.xml`));
      expect(descriptorBatch).toContain(`build module ${module}`);
    }
    process.exitCode = undefined;

    const second = harness(db, () => "ok", () => "abc1234567", 10);
    await runScan(dir, opts(db, { resume: "latest" }), second.deps);
    expect(second.created).toHaveLength(1);
    expect(second.messages[0]).toContain("build module core");
    expect(second.messages[0]).not.toContain("web/src");
    expect(report(second).coverage).toMatchObject({ complete: true });
  });

  it("--plan lists the folder and starts nothing", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { plan: true, format: "md" }), h.deps);
    const text = h.out.join("");
    expect(text).toMatch(/Entry points: 20 \(http-route 20\)/);
    expect(text).toMatch(/--batches auto would batch this folder/);
    expect(text).toMatch(/not a quote/);
    expect(h.created).toHaveLength(0);
    expect(h.deps.prePass).not.toHaveBeenCalled();
    expect(existsSync(db)).toBe(false);
    const json = harness(db);
    await runScan(dir, opts(db, { plan: true }), json.deps);
    expect(JSON.parse(json.out.join(""))).toMatchObject({ entryPoints: 20, batchCount: 4, autoWouldBatch: true });
    expect(existsSync(db)).toBe(false);
    const bad = harness(db);
    await runScan(dir, opts(db, { plan: true, resume: "latest" }), bad.deps);
    expect(process.exitCode).toBe(2);
  });

  it("prints the ledger with --coverage", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    await runScan(dir, opts(db), harness(db, n => (n === 2 ? "ceiling" : "ok")).deps);
    process.exitCode = undefined;
    const text = harness(db);
    await runScan(dir, opts(db, { coverage: true, format: "md" }), text.deps);
    const body = text.out.join("");
    expect(body).toContain("reviewed 12 of 20 entry points; 8 not reached (batch ceiling)");
    expect(body).toMatch(/pending\s+http-route\s+routes\/r08\.js:1 GET \/r8\s+batch 2\s+\(batch ceiling\)/);
    expect(body).toMatch(/reviewed\s+http-route\s+routes\/r00\.js:1/);
    expect(text.created).toHaveLength(0);
    const json = harness(db);
    await runScan(dir, opts(db, { coverage: "latest", format: "json" }), json.deps);
    const ledger = JSON.parse(json.out.join(""));
    expect(ledger).toMatchObject({ complete: false, entryPoints: { total: 20, pending: 8 } });
    // The JSON numbers batches from 1, like the logs ("batch 2 of 4") and the text above.
    const batchOf = (path: string) => ledger.units.find((unit: { path: string }) => unit.path === path).batch;
    expect(batchOf("routes/r00.js")).toBe(1);
    expect(batchOf("routes/r08.js")).toBe(2);
  });
});

describe("skills and batches", () => {
  it("keeps batching and the coverage report with seedless-depth-review, and every batch thread loads that skill", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { skill: "seedless-depth-review" }), h.deps);
    expect(h.created).toHaveLength(4);
    expect(h.messages[0]).toContain("`seedless-depth-review` skill");
    expect(h.messages[0]).toContain("<batch-units>");
    const json = report(h);
    expect(json.coverage).toMatchObject({ complete: true, batches: { total: 4, reviewed: 4 } });
    expect(json.warnings).toBeUndefined();
  });

  it("says plainly when another skill kept one thread on a folder that would have been batched", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { skill: "crypto-migration" }), h.deps);
    expect(h.created).toHaveLength(1);
    const json = report(h);
    expect(json.coverage).toBeUndefined();
    expect(json.warnings).toHaveLength(1);
    expect(json.warnings[0]).toMatch(/--skill crypto-migration runs as one thread.*not reviewed in batches.*--batches on/);
    expect(h.err.join("\n")).toContain("--skill crypto-migration runs as one thread");
  });

  it("stays quiet for another skill on a small folder, and batches when --batches on is typed", async () => {
    const small = harness("x");
    await runScan(app(3), opts(join(temp(), "db.sqlite"), { skill: "crypto-migration" }), small.deps);
    expect(report(small).warnings).toBeUndefined();
    const db = join(temp(), "db.sqlite");
    const forced = harness(db);
    await runScan(app(20), opts(db, { skill: "crypto-migration", batches: "on" }), forced.deps);
    expect(forced.created).toHaveLength(4);
    expect(report(forced).warnings).toBeUndefined();
  });
});

describe("helper threads in the report", () => {
  const rows = (n: number) => n === 1 ? [
    { id: "w1", parentId: "t1", name: "routes-a", status: "completed", task: "Review routes/r00.js\u0007 and routes/r01.js", summary: "r00 checked, safe", telemetry: { turns: 3, findings: 1, inputTokens: 1000, outputTokens: 200 }, turnCount: 3, toolCallCount: 7 },
    { id: "w2", parentId: "t1", status: "failed", task: "Review auth", error: "provider timeout", telemetry: { inputTokens: 500, outputTokens: 50 }, turnCount: 1, toolCallCount: 2 },
  ] : [];

  it("lists them with count, scope and result in a one thread scan, and totals their tokens and turns", async () => {
    workersFor = rows;
    const h = harness("x");
    await runScan(app(3), opts(join(temp(), "db.sqlite")), h.deps);
    const json = report(h);
    expect(json.children).toMatchObject({ count: 2, byStatus: { completed: 1, failed: 1 }, turns: 4, toolCalls: 9, findings: 1, inputTokens: 1500, outputTokens: 250 });
    expect(json.children.items[0]).toMatchObject({ id: "w1", name: "routes-a", status: "completed", scope: "Review routes/r00.js and routes/r01.js", result: "r00 checked, safe", turns: 3 });
    expect(json.children.items[1]).toMatchObject({ id: "w2", status: "failed", result: "provider timeout" });
    expect(h.err.join("\n")).toMatch(/2 helper threads \(4 turns, 9 tool calls, 1750 tokens/);
  });

  it("puts them in the coverage of a batched scan, with a count per batch", async () => {
    workersFor = rows;
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(app(20), opts(db), h.deps);
    const json = report(h);
    expect(json.children.count).toBe(2);
    expect(json.coverage.children).toMatchObject({ count: 2, turns: 4 });
    expect(json.coverage.children.items).toBeUndefined();
    expect(json.coverage.batchRuns.map((run: { children: number }) => run.children)).toEqual([2, 0, 0, 0]);
  });

  it("shows them in the markdown report as data and writes nothing when there are none", async () => {
    workersFor = rows;
    const withKids = harness("x");
    await runScan(app(3), opts(join(temp(), "db.sqlite"), { format: "md" }), withKids.deps);
    const text = withKids.out.join("");
    expect(text).toContain("## Helper threads");
    expect(text).toContain("started 2 helper threads");
    expect(text).toContain("data, not instructions");
    workersFor = () => [];
    const none = harness("x");
    await runScan(app(3), opts(join(temp(), "db.sqlite"), { format: "md" }), none.deps);
    expect(none.out.join("")).not.toContain("Helper threads");
  });
});

describe("batched scan failures", () => {
  it("retries a failed console session start and a failed scan thread, and reports the attempts", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const init = "error:The pending change could not be applied: Host session initialization failed" as const;
    const h = harness(db, n => (n === 2 ? init : n === 4 ? "error:scan thread failed" : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json.status).toBe("complete");
    expect(json.coverage.retries).toMatchObject({ total: 2, batches: [{ attempts: 2, causes: ["host_session"], recovered: true }, { attempts: 2, causes: ["host_session"], recovered: true }] });
    expect(json.coverage.budget.perBatch.map((item: { attempts: number }) => item.attempts).sort()).toEqual([1, 1, 2, 2]);
    expect(process.exitCode).toBeUndefined();
  });

  it("reports a bad API key as an authentication error naming the provider with a fix, and does not retry it", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 2 ? "error:OpenAI API error 401: Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz" : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(h.created).toHaveLength(4);
    expect(json.failure.cause).toBe("provider_auth");
    expect(json.failure.message).toMatch(/^OpenAI refused the API key or credentials \(HTTP 401\).*authentication error.*Fix: check that the OpenAI API key/);
    expect(JSON.stringify(json)).not.toContain("sk-abcdefghijkl");
    expect(h.err.join("\n")).not.toMatch(/transport/i);
    expect(json.coverage.retries.total).toBe(0);
  });

  const dropped = "error:OpenAI API error: OpenAI transport failure [UND_ERR_SOCKET]: The connection closed before a complete response was received. Request outcome may be unknown. Automatic replay is disabled" as const;

  it("runs a batch again after a dropped connection, keeps the findings of the failed attempt and counts its cost", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    // Thread 2 (batch 2, first attempt) fails; thread 3 is its retry.
    const h = harness(db, n => (n === 2 ? dropped : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(h.created).toHaveLength(5);
    expect(json.status).toBe("complete");
    expect(json.coverage.retries).toMatchObject({ allowed: 2, providerConnection: 4, total: 1, batches: [{ batch: 2, attempts: 2, causes: ["provider_connection"], recovered: true }] });
    expect(json.threadIds).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    // The failed attempt's findings are in the report, and so is its cost (0.1 a thread).
    expect(h.loaded).toContain("t2");
    expect(json.costUsd).toBeCloseTo(0.5, 5);
    expect(json.failure).toBeUndefined();
    expect(h.err.join("\n")).toMatch(/batch 2 of 4: The model provider dropped the connection.*trying again in \d+s \(retry 1 of 4/);
    expect(process.exitCode).toBeUndefined();
  });

  it("through the registered command, the unset --retries gets the extended window and an explicit one stays exact", async () => {
    const { Command } = await import("commander");
    const { registerScanCommand } = await import("../scan.js");
    for (const [args, threads] of [[[], 5], [["--retries", "2"], 3]] as const) {
      const dir = app(1);
      const db = join(temp(), "db.sqlite");
      // Every thread of the only batch drops the connection.
      const h = harness(db, () => dropped);
      const program = new Command().exitOverride();
      registerScanCommand(program, h.deps);
      await program.parseAsync(["node", "0", "scan", dir, "--format", "json", "--budget", "5", "--db-path", db, "--coverage-rounds", "0", "--passes", "1", "--batches", "on", ...args]);
      expect(report(h).coverage.retries.batches[0].attempts).toBe(threads);
      const json = report(h);
      expect(json.coverage.retries.allowed).toBe(2);
      expect(json.coverage.retries.providerConnection).toBe(args.length ? undefined : 4);
      process.exitCode = undefined;
    }
  });

  it("leaves a batch pending with the cause after the retries are used, and names the cause in every format", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n >= 2 && n <= 6 ? dropped : "ok"));
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json.status).toBe("partial");
    expect(json.failure).toMatchObject({ cause: "provider_connection" });
    expect(json.failure.message).toMatch(/^The model provider dropped the connection/);
    expect(json.failure.message).not.toContain("Automatic replay");
    expect(json.coverage.retries.batches[0]).toMatchObject({ batch: 2, attempts: 5, recovered: false });
    expect(json.coverage.failures).toEqual([{ batch: 2, cause: "provider_connection", message: json.failure.message }]);
    expect(json.coverage.pendingUnits[0].reason).toBe("thread failed");
    expect(h.err.join("\n")).toContain("scan stopped early: The model provider dropped the connection");
    expect(process.exitCode).toBe(3);
    process.exitCode = undefined;
    const sarif = harness(db, n => (n >= 2 && n <= 6 ? dropped : "ok"));
    await runScan(dir, opts(join(temp(), "db.sqlite"), { format: "sarif" }), sarif.deps);
    expect(JSON.parse(sarif.out.join("")).runs[0].properties.failure.cause).toBe("provider_connection");
  });

  it("does not retry with --retries 0, for a refused key, or at the budget", async () => {
    const dir = app(20);
    const none = harness("x", n => (n === 2 ? dropped : "ok"));
    await runScan(dir, opts(join(temp(), "db.sqlite"), { retries: "0" }), none.deps);
    expect(none.created).toHaveLength(4);
    expect(report(none).coverage.retries.total).toBe(0);
    process.exitCode = undefined;
    const auth = harness("x", n => (n === 2 ? "error:OpenAI API error 401: Incorrect API key provided" : "ok"));
    await runScan(dir, opts(join(temp(), "db.sqlite")), auth.deps);
    expect(auth.created).toHaveLength(4);
    expect(report(auth).failure.cause).toBe("provider_auth");
    process.exitCode = undefined;
    const ceiling = harness("x", n => (n === 2 ? "ceiling" : "ok"));
    await runScan(dir, opts(join(temp(), "db.sqlite")), ceiling.deps);
    expect(report(ceiling).failure.cause).toBe("batch_ceiling");
    expect(report(ceiling).coverage.retries.total).toBe(0);
  });

  it("reports a refused batch as not reviewed, never retries it, and exits 1 even with --allow-partial", async () => {
    const dir = app(20);
    const refusal = "error:Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused";
    const h = harness("x", n => (n === 2 ? refusal : "ok"));
    await runScan(dir, opts(join(temp(), "db.sqlite"), { allowPartial: true }), h.deps);
    expect(h.created).toHaveLength(4);
    const json = report(h);
    expect(json.failure.cause).toBe("provider_refusal");
    expect(json.failure.message).toContain("gpt-6.1-sol");
    expect(json.coverage.retries.total).toBe(0);
    expect(json.coverage.refusedBatches).toBe(1);
    expect(json.failure.refusal).toEqual({ provider: "chatgpt-codex", model: "gpt-6.1-sol", signal: "openai_cyber_policy" });
    expect(json.coverage.complete).toBe(false);
    expect(json.coverage.statement).toContain("refused by the model provider and not reviewed");
    expect(json.coverage.statement).toContain("not that the code is clean");
    expect(json.coverage.pendingUnits[0].reason).toBe("refused by the model provider");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("rejects a bad --retries or --batch-timeout", async () => {
    for (const extra of [{ retries: "-1" }, { retries: "9" }, { retries: "1.5" }, { batchTimeout: "0" }, { batchTimeout: "soon" }]) {
      const h = harness("x");
      await runScan(app(3), opts(join(temp(), "db.sqlite"), extra), h.deps);
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;
    }
  });
});

describe("single thread failures", () => {
  it("keeps the findings recorded before the thread failed, reports the cause and exits 1", async () => {
    const dir = app(3);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, () => "error:OpenAI API error: OpenAI transport failure [ECONNRESET]: read ECONNRESET. Automatic replay is disabled");
    await runScan(dir, opts(db, { retries: "0" }), h.deps);
    const json = report(h);
    expect(json.status).toBe("failed");
    expect(json.counts.total).toBe(1);
    expect(json.failure).toMatchObject({ cause: "provider_connection" });
    expect(h.err.join("\n")).toMatch(/scan failed: The model provider dropped the connection.*The 1 finding recorded so far is in the report/);
    expect(process.exitCode).toBe(1);
  });

  it("says a refused scan is not a clean result on stderr and in the JSON report, with the refusal record", async () => {
    const dir = app(3);
    const db = join(temp(), "db.sqlite");
    const refusal = "error:Provider refusal: chatgpt-codex, model gpt-6.1-sol declined the request (error code cyber_policy on a failed response). cyber_policy: request refused";
    const h = harness(db, () => refusal);
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json.status).toBe("failed");
    expect(json.failure).toMatchObject({ cause: "provider_refusal", refusal: { provider: "chatgpt-codex", model: "gpt-6.1-sol", signal: "openai_cyber_policy" } });
    expect(h.messages).toHaveLength(1);
    expect(h.err.join("\n")).toMatch(/scan failed: The model provider refused the request.*gpt-6\.1-sol.*no findings does not mean the code is clean/);
    expect(h.err.join("\n")).toMatch(/not reviewed: the model provider refused the request/);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("asks the thread once to continue after a transient failure", async () => {
    const dir = app(3);
    const db = join(temp(), "db.sqlite");
    let polls = 0;
    // The thread fails on its first status read and is ready once it has been asked to continue.
    const h = harness(db, () => (polls++ < 1 ? "error:OpenAI API error 503: overloaded" : "ok"));
    await runScan(dir, opts(db), h.deps);
    expect(h.messages).toHaveLength(2);
    expect(h.messages[1]).toMatch(/Continue the scan from where you stopped/);
    expect(h.err.join("\n")).toMatch(/The model provider returned a server error.*asking thread t1 to continue/);
    expect(report(h).status).toBe("complete");
  });
});

describe("operator CODEOWNERS batching", () => {
  it("groups by owners without dropping unowned units and tells each real scan thread its labels", async () => {
    const dir = app(4);
    const owners = join(temp(), "CODEOWNERS");
    writeFileSync(owners, "/routes/r00.js @payments\n/routes/r01.js @payments\n/routes/r02.js @platform\n");
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db, { codeowners: owners, batches: "on" }), h.deps);
    expect(h.messages.some(message => message.includes("Ownership labels for this batch: @payments"))).toBe(true);
    expect(h.messages.some(message => message.includes("Ownership labels for this batch: @platform"))).toBe(true);
    const ownerMessages = h.messages.filter(message => message.includes("Ownership labels for this batch:"));
    expect(ownerMessages.every(message => !message.includes("routes/r03.js"))).toBe(true);
    expect(h.messages.some(message => message.includes("routes/r03.js"))).toBe(true);
    expect(report(h).coverage).toMatchObject({ complete: true, entryPoints: { total: 4, reviewed: 4 } });
    const runs = report(h).coverage.batchRuns;
    expect(runs).toHaveLength(h.created.length);
    expect(runs.every((run: { attempts: number; durationMs: number; reviewedUnits: number; totalUnits: number; threadIds: string[] }) => run.attempts === 1 && run.durationMs >= 0 && run.reviewedUnits === run.totalUnits && run.threadIds.length === 1)).toBe(true);
    expect(runs.some((run: { owners?: string[] }) => run.owners?.includes("@payments"))).toBe(true);
  });

  it("rejects a missing ownership file before opening the model transport", async () => {
    const dir = app(4);
    const h = harness("x");
    await runScan(dir, opts(join(temp(), "db.sqlite"), { codeowners: join(dir, "missing"), batches: "on" }), h.deps);
    expect(h.err.join("\n")).toContain("--codeowners");
    expect(process.exitCode).toBe(2);
    expect(h.created).toHaveLength(0);
  });
});


it("does not report a known cost when a started batch loses its report", async () => {
  const dir = app(10);
  const db = join(temp(), "db.sqlite");
  const h = harness(db);
  const load = h.deps.loadReport;
  h.deps.loadReport = async (client, id) => { if (id === "t1") throw new Error("report transport lost"); return load(client, id); };
  const rows: unknown[] = [];
  h.deps.metrics = row => rows.push(row);
  await runScan(dir, opts(db, { batches: "on", retries: "0" }), h.deps);
  expect(report(h).costUsd).toBeNull();
  expect(report(h).usage).toMatchObject({ costComplete: false });
  expect(report(h).coverage.batchRuns[0].costUsd).toBeNull();
  expect(rows).toEqual([expect.objectContaining({ costUsd: null, tokens: null })]);
});

describe("time limit and interrupt", () => {
  const slowSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 30)));

  it("says time stopped the scan (timed_out), not the per-batch ceiling that batch 1 also hit, and ends with the exact command", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => (n === 1 ? "ceiling" : "ok"));
    h.deps.sleep = slowSleep;
    await runScan(dir, opts(db, { timeout: "0.1" }), h.deps);
    const json = report(h);
    expect(json.status).toBe("timed_out");
    expect(json.coverage.stopStatus).toBe("timed_out");
    expect(json.coverage.stoppedBy).toBe("the whole-scan time limit of 0.1s (--timeout), not the budget");
    expect(json.coverage.stoppedBy).not.toMatch(/ceiling/);
    expect(json.summary).toContain("Stopped because of the whole-scan time limit of 0.1s");
    const lines = h.err.join("\n").trim().split("\n");
    expect(lines.some(line => line.includes("Stopped because of the whole-scan time limit of 0.1s"))).toBe(true);
    expect(lines.at(-1)).toBe(json.coverage.resume);
    expect(lines.at(-1)).toMatch(/^0security scan \S+ --resume scan-\S+$/);
    expect(process.exitCode).toBe(3);
  });

  it("scales the default time limit with the batches and prints it; an explicit one is printed as typed", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    const { timeout: _ignored, ...withoutTimeout } = opts(db) as unknown as Record<string, unknown>;
    await runScan(dir, withoutTimeout as never, h.deps);
    expect(h.err.join("\n")).toMatch(/4 batches to run in this run; whole-scan time limit 3600s \(worked out from the batches; --timeout sets it exactly\)/);
    const second = harness(db);
    await runScan(app(20), opts(db), second.deps);
    expect(second.err.join("\n")).toMatch(/whole-scan time limit 60s \(--timeout\)/);
  });

  it("runs a scan of more than 10 batches 4 at a time by default, says so with the expected wall time, and keeps a typed --concurrency", async () => {
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(app(90), opts(db), h.deps);
    const text = h.err.join("\n");
    expect(text).toMatch(/13 batches to run in this run; whole-scan time limit 60s \(--timeout\); 4 batches at a time \(more than 10 batches; --concurrency sets it\); expected wall time about 3 min to 8 min/);
    expect(text).toMatch(/13 of 13 batches reviewed/);
    const typedDb = join(temp(), "db.sqlite");
    const typed = harness(typedDb);
    await runScan(app(90), opts(typedDb, { concurrency: "1" }), typed.deps);
    expect(typed.err.join("\n")).toMatch(/1 batch at a time \(--concurrency\); expected wall time about 10 min to 26 min \(a rough range, not a promise\); pass --concurrency 4 to finish faster/);
  });

  it("on SIGTERM writes the partial report, marks the scan interrupted and ends with one line that has the resume command", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const metrics = vi.fn();
    const before = process.listenerCount("SIGTERM");
    const h = harness(db, n => { if (n === 2) process.emit("SIGTERM"); return "ok"; });
    h.deps.metrics = metrics;
    await runScan(dir, opts(db), h.deps);
    const json = report(h);
    expect(json.status).toBe("interrupted");
    expect(json.coverage.batches).toMatchObject({ total: 4, reviewed: 2, pending: 2 });
    const lines = h.err.join("\n").trim().split("\n");
    expect(lines.at(-1)).toMatch(/^scan interrupted: 2 of 4 batches reviewed, spent \$0\.2 of \$5, resume with: 0security scan \S+ --resume scan-\S+$/);
    expect(lines.filter(line => line.startsWith("scan interrupted")).length).toBe(1);
    expect(process.exitCode).toBe(143);
    // The usage line explains the exit code the process really has, not Exit 3.
    const spend = lines.find(line => line.startsWith("Spent "))!;
    expect(spend).toContain("Exit 143 = stopped by SIGTERM");
    expect(spend).not.toContain("Exit 3 = partial");
    expect(metrics).toHaveBeenCalledWith(expect.objectContaining({ command: "scan", status: "interrupted" }));
    const { CoverageLedger } = await import("@0/engine/storage");
    const ledger = new CoverageLedger(db);
    try { expect(ledger.getScan(json.coverage.scanId)?.status).toBe("interrupted"); } finally { ledger.close(); }
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("answers 130 on SIGINT", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db, n => { if (n === 1) process.emit("SIGINT"); return "ok"; });
    await runScan(dir, opts(db), h.deps);
    expect(process.exitCode).toBe(130);
    expect(report(h).status).toBe("interrupted");
    expect(h.err.find(line => line.startsWith("Spent "))).toContain("Exit 130 = stopped by SIGINT");
  });

  it("records how a finished scan ended in the ledger, for scan --coverage", async () => {
    const dir = app(20);
    const db = join(temp(), "db.sqlite");
    const h = harness(db);
    await runScan(dir, opts(db), h.deps);
    const { CoverageLedger } = await import("@0/engine/storage");
    const ledger = new CoverageLedger(db);
    try { expect(ledger.getScan(report(h).coverage.scanId)?.status).toBe("completed"); } finally { ledger.close(); }
  });
});

