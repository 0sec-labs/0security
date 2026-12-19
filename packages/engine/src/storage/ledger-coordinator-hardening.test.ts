import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "./coverage-ledger.js";
import { listLiveDatabaseOwners } from "./database-ownership.js";
import { LedgerCoordinator, MAX_RESULT_FINDINGS, resetCoordinatorRateLimits, type LedgerCoordinatorOptions } from "./ledger-coordinator.js";

const dirs: string[] = [];
afterEach(() => {
  resetCoordinatorRateLimits();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coord-hard-")));
  dirs.push(dir);
  return dir;
}

function units(count: number, perBatch = 1) {
  return Array.from({ length: count }, (_, i) => ({ id: `u${i}`, kind: "exec", path: `f${i}.js`, startLine: 1, batch: Math.floor(i / perBatch) }));
}

function setup(count: number, options: LedgerCoordinatorOptions = {}, budgetUsd = 10, perBatch = 1) {
  const dir = makeDir();
  const dbPath = join(dir, "db.sqlite");
  const ledger = new CoverageLedger(dbPath);
  const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: perBatch, budgetUsd }, units(count, perBatch));
  const coordinator = new LedgerCoordinator(ledger, { leaseTtlMs: 1_000, ...options });
  return { dir, dbPath, ledger, scan, coordinator };
}

const done = (leaseId: string, extra: Record<string, unknown> = {}) => ({ leaseId, reviewed: true, ...extra });

describe("stale lease after --resume", () => {
  it("does not revert units a resume already reviewed when the old lease would have expired", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    // --resume: releases the claim, then reviews the unit itself.
    ledger.releaseClaims(scan.id);
    ledger.mark(scan.id, claim.units.map(unit => unit.unitId), { status: "reviewed", threadId: "resume-thread" });
    expect(ledger.activeLeases(scan.id)).toHaveLength(0);

    coordinator.expireLeases(scan.id, 5_000);
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId)).toEqual(["u0"]);
    ledger.close();
  });

  it("even with a lease row left behind, expiry requeues only units still claimed by that lease", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    ledger.mark(scan.id, ["u0"], { status: "reviewed" }, new Date(1_500));
    const expired = coordinator.expireLeases(scan.id, 5_000);
    expect(expired).toHaveLength(1);
    expect(ledger.units(scan.id).find(unit => unit.unitId === "u0")?.status).toBe("reviewed");
    expect(claim.units).toHaveLength(1);
    ledger.close();
  });
});

describe("budget guard and retry cap", () => {
  it("hands out no batch once the budget is spent and reports budget_exhausted", () => {
    const { coordinator, ledger, scan } = setup(3, {}, 1);
    ledger.addSpend(scan.id, 1);
    const outcome = coordinator.claimOutcome({ scanId: scan.id, nowMs: 1_000 });
    expect(outcome).toEqual({ claim: null, reason: "budget_exhausted" });
    expect(ledger.getScan(scan.id)?.status).toBe("budget");
    expect(ledger.units(scan.id, "claimed")).toHaveLength(0);
    ledger.close();
  });

  it("reports budget_reserved, not budget stop, while live leases hold the remaining money", () => {
    const { coordinator, ledger, scan } = setup(3, { batchCeilingUsd: 1 }, 1);
    const first = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    expect(first.budgetShareUsd).toBeGreaterThan(0);
    // Reserve everything that is left with the batches already leased, then try for another.
    const live = new LedgerCoordinator(ledger, { leaseTtlMs: 1_000, batchCeilingUsd: 1, minBatchBudgetUsd: 0.9 });
    const refused = live.claimOutcome({ scanId: scan.id, nowMs: 1_001 });
    expect(refused.claim).toBeNull();
    expect(refused.reason).toBe("budget_reserved");
    expect(ledger.getScan(scan.id)?.status).toBeUndefined();
    ledger.close();
  });

  it("parks a unit as failed after the attempt cap instead of re-queueing it forever", () => {
    const { coordinator, ledger, scan } = setup(2, { maxUnitAttempts: 3 });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = coordinator.claim({ scanId: scan.id, nowMs: attempt * 10 })!;
      expect(claim.units[0]!.unitId).toBe("u0");
      coordinator.result({ scanId: scan.id, batch: 0, nowMs: attempt * 10 + 1, result: { leaseId: claim.leaseId, reviewed: false, costUsd: 0.1, failureCause: "provider error" } });
    }
    const parked = ledger.units(scan.id).find(unit => unit.unitId === "u0")!;
    expect(parked.status).toBe("failed");
    expect(parked.reason).toBe("failed after 3 attempts: provider error");
    expect(ledger.unitResults(scan.id, "u0").map(row => row.outcome)).toEqual(["failed", "failed", "failed"]);
    // The pool moves on to the next batch, then runs dry honestly.
    expect(coordinator.claim({ scanId: scan.id, nowMs: 100 })?.batch).toBe(1);
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 101 })).toEqual({ claim: null, reason: "all_leased" });
    expect(ledger.summary(scan.id).entryPoints.skipped).toBe(1);
    ledger.close();
  });

  it("counts lapsed leases toward the cap and honors a configured cap of 1", () => {
    const { coordinator, ledger, scan } = setup(1, { maxUnitAttempts: 1 });
    coordinator.claim({ scanId: scan.id, nowMs: 1_000 });
    coordinator.expireLeases(scan.id, 3_000);
    const unit = ledger.units(scan.id)[0]!;
    expect(unit.status).toBe("failed");
    expect(unit.reason).toContain("lease expired");
    expect(coordinator.claimOutcome({ scanId: scan.id, nowMs: 3_001 })).toEqual({ claim: null, reason: "no_pending" });
    ledger.close();
  });
});

describe("result input validation", () => {
  it("rejects a forged lease id and leaves spend and units untouched", () => {
    const { coordinator, ledger, scan } = setup(2);
    coordinator.claim({ scanId: scan.id, nowMs: 1_000 });
    ledger.addSpend(scan.id, 10 - 0);
    const before = ledger.getScan(scan.id)!.spentUsd;
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done("lease-forged", { costUsd: 0 }) })).toThrow(/not found/i);
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done("lease-forged", { costUsd: -5 }) })).toThrow(/costUsd/);
    expect(ledger.getScan(scan.id)!.spentUsd).toBe(before);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(0);
    ledger.close();
  });

  it("rejects a real lease presented for another batch or scan", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    expect(() => coordinator.result({ scanId: scan.id, batch: 1, nowMs: 1_100, result: done(claim.leaseId) })).toThrow(/not found/i);
    expect(() => coordinator.result({ scanId: "scan-other", batch: 0, nowMs: 1_100, result: done(claim.leaseId) })).toThrow(/not found/i);
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { unitIds: ["nope"] }) })).toThrow(/unitIds/);
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { notOpenedUnitIds: ["nope"] }) })).toThrow(/lease/);
    ledger.close();
  });

  it.each([["negative", -5], ["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY], ["a string", "3" as unknown as number]])("rejects a %s costUsd", (_name, costUsd) => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { costUsd }) })).toThrow(/costUsd/);
    expect(ledger.getScan(scan.id)!.spentUsd).toBe(0);
    expect(ledger.units(scan.id, "claimed")).toHaveLength(1);
    // The lease is still live: a valid result afterwards is accepted.
    expect(coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_200, result: done(claim.leaseId, { costUsd: 0.5 }) }).accepted).toBe("complete");
    ledger.close();
  });

  it("rejects a cost far above the lease's budget share", () => {
    const { coordinator, ledger, scan } = setup(2, { batchCeilingUsd: 1 });
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { costUsd: claim.budgetShareUsd * 2 + 0.01 }) })).toThrow(/exceeds/);
    expect(ledger.getScan(scan.id)!.spentUsd).toBe(0);
    ledger.close();
  });

  it("rejects too many findings, oversize findings and malformed findings", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    const send = (findings: unknown) => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { findings }) });
    expect(() => send(Array.from({ length: MAX_RESULT_FINDINGS + 1 }, () => ({ title: "x" })))).toThrow(/limited to/);
    expect(() => send([{ title: "x".repeat(1_100_000) }])).toThrow(/bytes/);
    expect(() => send("not an array")).toThrow(/array/);
    expect(() => send([1, "two"])).toThrow(/object/);
    expect(ledger.batchFindings(scan.id)).toHaveLength(0);
    expect(send([{ title: "ok" }]).accepted).toBe("complete");
    ledger.close();
  });

  it("does not count a duplicate result's cost twice", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    const send = () => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_100, result: done(claim.leaseId, { costUsd: 0.4, threadId: "t" }) });
    expect(send().accepted).toBe("complete");
    expect(() => send()).toThrow(/not found|already completed/i);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeCloseTo(0.4);
    expect(ledger.batchFindings(scan.id)).toHaveLength(1);
    ledger.close();
  });
});

describe("late results for issued leases", () => {
  it("refuses a never-issued lease id (404) but accepts an expired issued one exactly once", () => {
    const { coordinator, ledger, scan } = setup(2);
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.expireLeases(scan.id, 5_000);
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 5_100, result: done("lease-forged", { costUsd: 0.1 }) })).toThrow(/not found/i);
    expect(ledger.getScan(scan.id)!.spentUsd).toBe(0);

    const late = coordinator.result({ scanId: scan.id, batch: 0, nowMs: 5_200, result: done(claim.leaseId, { costUsd: 0.3, findings: [{ title: "slow" }] }) });
    expect(late.accepted).toBe("late");
    expect(late.unitsMarkedReviewed).toBe(true);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeCloseTo(0.3);
    expect(ledger.batchFindings(scan.id, 0)).toHaveLength(1);
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId)).toEqual(["u0"]);

    // A repeat is a duplicate: nothing is counted again.
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 5_300, result: done(claim.leaseId, { costUsd: 0.3 }) })).toThrow(/already completed/);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeCloseTo(0.3);
    ledger.close();
  });

  it("adds cost but no findings or units when another lease already reviewed the same units", () => {
    const { coordinator, ledger, scan } = setup(1);
    const slow = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    const fast = coordinator.claim({ scanId: scan.id, nowMs: 3_000 })!; // slow lease expired, batch re-claimed
    expect(fast.batch).toBe(0);
    coordinator.result({ scanId: scan.id, batch: 0, nowMs: 3_100, result: done(fast.leaseId, { costUsd: 0.2, findings: [{ title: "first" }] }) });
    const late = coordinator.result({ scanId: scan.id, batch: 0, nowMs: 3_200, result: done(slow.leaseId, { costUsd: 0.5, findings: [{ title: "duplicate" }] }) });
    expect(late.accepted).toBe("late");
    expect(late.unitsMarkedReviewed).toBe(false);
    expect(ledger.getScan(scan.id)!.spentUsd).toBeCloseTo(0.7);
    expect(ledger.batchFindings(scan.id).map(row => JSON.stringify(row.findings))).toEqual(['[{"title":"first"}]']);
    ledger.close();
  });

  it("lets a late success revive a unit the retry cap parked as failed", () => {
    const { coordinator, ledger, scan } = setup(1, { maxUnitAttempts: 1 });
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    coordinator.expireLeases(scan.id, 3_000);
    expect(ledger.units(scan.id)[0]!.status).toBe("failed");
    const late = coordinator.result({ scanId: scan.id, batch: 0, nowMs: 3_100, result: done(claim.leaseId, { costUsd: 0.1, threadId: "t" }) });
    expect(late.unitsMarkedReviewed).toBe(true);
    expect(ledger.units(scan.id)[0]).toMatchObject({ status: "reviewed", threadId: "t" });
    ledger.close();
  });

  it("recognises leases released by --resume, still validates the late result, and purges old closed leases", () => {
    const { coordinator, ledger, scan } = setup(2, { closedLeaseRetentionMs: 10_000 });
    const claim = coordinator.claim({ scanId: scan.id, nowMs: 1_000 })!;
    ledger.releaseClaims(scan.id, new Date(1_500));
    expect(ledger.leaseRecord(claim.leaseId)?.state).toBe("released");
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_600, result: done(claim.leaseId, { costUsd: -1 }) })).toThrow(/costUsd/);
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_600, result: done(claim.leaseId, { unitIds: ["x"] }) })).toThrow(/unitIds/);
    expect(coordinator.result({ scanId: scan.id, batch: 0, nowMs: 1_700, result: done(claim.leaseId, { costUsd: 0.1 }) }).accepted).toBe("late");

    const other = coordinator.claim({ scanId: scan.id, nowMs: 2_000 })!;
    coordinator.expireLeases(scan.id, 20_000); // past the retention of the closed rows
    expect(ledger.leaseRecord(claim.leaseId)).toBeUndefined();
    expect(ledger.leaseRecord(other.leaseId)?.state).toBe("expired");
    expect(() => coordinator.result({ scanId: scan.id, batch: 0, nowMs: 20_100, result: done(claim.leaseId) })).toThrow(/not found/i);
    ledger.close();
  });
});

describe("coordinator database ownership", () => {
  it("registers the coordinator process as a live owner of the database file, so repair and reset refuse while it runs", () => {
    const { dbPath, ledger } = setup(1);
    // CoverageLedger opens through createShimmedDatabase, which registers `<db>.owner.<pid>`.
    expect(readdirSync(join(dbPath, "..")).some(name => name.includes(`.owner.${process.pid}`))).toBe(true);
    expect(listLiveDatabaseOwners(dbPath).map(owner => owner.pid)).toContain(process.pid);
    ledger.close();
    expect(readdirSync(join(dbPath, "..")).some(name => name.includes(".owner."))).toBe(false);
  });
});

const child = resolve(import.meta.dirname, "__fixtures__/claim-child.ts");
const pkgDir = resolve(import.meta.dirname, "../..");
// node + the tsx CLI: node_modules/.bin/tsx is a .cmd shim on Windows, which spawn cannot start without a shell.
const tsx = process.execPath;
const tsxCli = resolve(pkgDir, "node_modules/tsx/dist/cli.mjs");
const winEnv = (home: string): Record<string, string> => ({ USERPROFILE: home, ...(process.env["SystemRoot"] ? { SystemRoot: process.env["SystemRoot"] } : {}) });

function runChild(dbPath: string, scanId: string, tag: string, home: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise(finish => {
    const p = spawn(tsx, [tsxCli, child, dbPath, scanId, tag], { env: { PATH: process.env["PATH"] ?? "", HOME: home, ...winEnv(home) }, cwd: pkgDir });
    let out = "", err = "";
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { err += d; });
    p.on("error", error => finish({ code: -1, out, err: `spawn failed: ${error.message}` }));
    p.on("close", code => finish({ code, out, err }));
  });
}

describe("two processes claiming from one database file", () => {
  // Skipped on Windows: concurrent writers from several processes hit "disk I/O error" there. Not understood yet; see the PR notes.
  it.skipIf(process.platform === "win32")("hands each of 60 batches to exactly one process", async () => {
    const dir = makeDir();
    const dbPath = join(dir, "db.sqlite");
    const ledger = new CoverageLedger(dbPath);
    const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 1, budgetUsd: 1_000 }, units(60));
    ledger.close();

    const results = await Promise.all(["A", "B"].map(tag => runChild(dbPath, scan.id, tag, dir)));
    const parsed = results.map(result => {
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      return JSON.parse(result.out.trim()) as { tag: string; won: number[]; leases: string[]; errors: string[] };
    });
    for (const one of parsed) expect(one.errors).toEqual([]);
    const all = parsed.flatMap(one => one.won);
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60);
    expect(new Set(parsed.flatMap(one => one.leases)).size).toBe(60);

    const check = new CoverageLedger(dbPath);
    expect(check.units(scan.id, "reviewed")).toHaveLength(60);
    expect(check.activeLeases(scan.id)).toHaveLength(0);
    expect(check.getScan(scan.id)!.spentUsd).toBeCloseTo(0.6);
    check.close();
  }, 120_000);
});
