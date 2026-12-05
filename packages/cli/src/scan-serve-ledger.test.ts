import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger, LedgerCoordinator } from "@0/engine/storage";
import { UsageError } from "./commands/output.js";
import {
  drainLedgerWithWorkers,
  isWorkerCount,
  MAX_SERVE_WORKERS,
  parseWorkerCount,
  resolveScanWorkerMode,
  serveCoordinatorOptions,
  validateServeLedgerOptions,
} from "./scan-serve-ledger.js";
import type { BatchOutcome } from "./scan-batches.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("resolveScanWorkerMode / parseWorkerCount", () => {
  it("keeps the default inline path when neither flag is set", () => {
    expect(resolveScanWorkerMode({})).toEqual({ kind: "inline" });
    expect(resolveScanWorkerMode({ serveLedger: false })).toEqual({ kind: "inline" });
  });

  it("treats --serve-ledger alone as one worker via the coordinator", () => {
    expect(resolveScanWorkerMode({ serveLedger: true })).toEqual({ kind: "serve", workers: 1 });
  });

  it("parses --workers into a branded positive count and implies serve mode", () => {
    const mode = resolveScanWorkerMode({ workers: "4" });
    expect(mode).toEqual({ kind: "serve", workers: 4 });
    if (mode.kind !== "serve") throw new Error("expected serve");
    expect(isWorkerCount(mode.workers)).toBe(true);
  });

  it("accepts --serve-ledger with --workers together", () => {
    expect(resolveScanWorkerMode({ serveLedger: true, workers: "3" })).toEqual({ kind: "serve", workers: 3 });
  });

  it("rejects invalid --workers values at the boundary", () => {
    for (const raw of ["0", "-1", "1.5", "abc", "", "17", String(MAX_SERVE_WORKERS + 1)]) {
      expect(() => parseWorkerCount(raw)).toThrow(UsageError);
      expect(() => resolveScanWorkerMode({ workers: raw })).toThrow(UsageError);
    }
  });

  it("accepts the ceiling and rejects above it", () => {
    expect(parseWorkerCount(String(MAX_SERVE_WORKERS))).toBe(MAX_SERVE_WORKERS);
    expect(() => parseWorkerCount(String(MAX_SERVE_WORKERS + 1))).toThrow(/1 to 16/);
  });

  it("rejects serve mode with --batches off or --passes > 1", () => {
    expect(() => validateServeLedgerOptions({ serveLedger: true, batches: "off" }, 1)).toThrow(/batched scan/);
    expect(() => validateServeLedgerOptions({ workers: "2" }, 2)).toThrow(/--passes/);
    expect(validateServeLedgerOptions({ workers: "2", batches: "on" }, 1)).toEqual({ kind: "serve", workers: 2 });
  });
});

describe("drainLedgerWithWorkers", () => {
  const units = [
    { id: "a", kind: "http-route", path: "a.js", startLine: 1, batch: 0 },
    { id: "b", kind: "http-route", path: "b.js", startLine: 2, batch: 0 },
    { id: "c", kind: "exec", path: "c.js", startLine: 3, batch: 1 },
    { id: "d", kind: "exec", path: "d.js", startLine: 4, batch: 1 },
    { id: "e", kind: "other", path: "lib", files: ["lib/x.js"], batch: 2 },
    { id: "f", kind: "other", path: "lib", files: ["lib/y.js"], batch: 3 },
  ];

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "serve-ledger-"));
    dirs.push(dir);
    const ledger = new CoverageLedger(join(dir, "db.sqlite"));
    const scan = ledger.createScan({ folder: "/repo", label: "/repo", gitHead: "abc", batchSize: 8, budgetUsd: 10 }, units);
    const coordinator = new LedgerCoordinator(ledger, serveCoordinatorOptions({ batchTimeoutSeconds: 60 }));
    const batches = [0, 1, 2, 3].map(index => ({
      index,
      units: units.filter(unit => unit.batch === index).map(unit => ({
        id: unit.id,
        kind: unit.kind as "http-route" | "exec" | "other",
        path: unit.path,
        ...(unit.startLine !== undefined ? { startLine: unit.startLine } : {}),
        ...(unit.files !== undefined ? { files: unit.files } : {}),
      })),
    }));
    return { ledger, scan, coordinator, batches };
  }

  const ok = (batchIndex: number, cost = 0.05): BatchOutcome => ({
    reviewed: true,
    budgetExhausted: false,
    timedOut: false,
    failed: false,
    costUsd: cost,
    threadId: `t-${batchIndex}`,
  });

  it("drains a synthetic ledger with n workers without double-claiming", async () => {
    const { ledger, scan, coordinator, batches } = setup();
    const claimed: number[] = [];
    const peak = { n: 0, running: 0 };

    const result = await drainLedgerWithWorkers({
      coordinator,
      scanId: scan.id,
      gitHead: "abc",
      batches,
      workers: parseWorkerCount("3"),
      renewEveryMs: 60_000,
      sleep: async ms => { await new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))); },
      run: async (batch, budget) => {
        expect(budget).toBeGreaterThan(0);
        claimed.push(batch.index);
        peak.running++;
        peak.n = Math.max(peak.n, peak.running);
        await new Promise(resolve => setTimeout(resolve, 15));
        peak.running--;
        return ok(batch.index);
      },
    });

    expect(claimed.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    expect(new Set(claimed).size).toBe(4);
    expect(peak.n).toBeGreaterThan(1);
    expect(result.outcomes).toHaveLength(4);
    expect(result.spentUsd).toBeCloseTo(0.2);
    expect(ledger.units(scan.id, "reviewed").map(unit => unit.unitId).sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(ledger.units(scan.id, "pending")).toHaveLength(0);
    expect(ledger.units(scan.id, "claimed")).toHaveLength(0);
    expect(ledger.getScan(scan.id)?.threadIds?.sort()).toEqual(["t-0", "t-1", "t-2", "t-3"]);
    expect(ledger.activeLeases(scan.id)).toHaveLength(0);
    ledger.close();
  });

  it("still drains with one worker (serve-ledger default)", async () => {
    const { ledger, scan, coordinator, batches } = setup();
    const order: number[] = [];
    await drainLedgerWithWorkers({
      coordinator,
      scanId: scan.id,
      gitHead: "abc",
      batches,
      workers: parseWorkerCount("1"),
      sleep: async ms => { await new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))); },
      run: async batch => {
        order.push(batch.index);
        return ok(batch.index, 0.01);
      },
    });
    expect(order).toEqual([0, 1, 2, 3]);
    expect(ledger.units(scan.id, "reviewed")).toHaveLength(6);
    ledger.close();
  });

  it("does not double-claim when two workers race on an empty pending set after the last batch", async () => {
    const { ledger, scan, coordinator, batches } = setup();
    const seen = new Map<number, number>();
    await drainLedgerWithWorkers({
      coordinator,
      scanId: scan.id,
      gitHead: "abc",
      batches,
      workers: parseWorkerCount("4"),
      sleep: async ms => { await new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))); },
      run: async batch => {
        seen.set(batch.index, (seen.get(batch.index) ?? 0) + 1);
        return ok(batch.index, 0.02);
      },
    });
    expect([...seen.values()].every(count => count === 1)).toBe(true);
    expect(seen.size).toBe(4);
    ledger.close();
  });
});
