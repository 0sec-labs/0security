/**
 * Stubbed acceptance for issue #934: per-unit attempt count, failure class and redacted error land in the ledger and in
 * `scan --coverage` text. No paid model calls.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoverageLedger } from "@0/engine/storage";
import { coverageText } from "./scan-batched.js";
import { runBatches, type BatchOutcome } from "./scan-batches.js";
import { scrubFailureText } from "./scan-failure.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const units = [{ id: "u0", kind: "http-route" as const, path: "f0.js", startLine: 1 }];
const batches = [{ index: 0, units }];
const record = { model: "stub", settingsHash: "h", settings: { model: "stub" }, roots: [] as string[] };
const transient = (): BatchOutcome => ({
  threadId: "t", reviewed: false, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: true,
  error: "OpenAI transport failure [UND_ERR_SOCKET]: The connection closed before a complete response was received. key=sk-abcdefghijklmnopqrstuvwxyz",
  failure: { cause: "provider_connection", transient: true, message: scrubFailureText("The model provider dropped the connection: [UND_ERR_SOCKET] key=sk-abcdefghijklmnopqrstuvwxyz") },
});
const ok = (): BatchOutcome => ({ threadId: "t", reviewed: true, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: false });

function openLedger() {
  const dir = mkdtempSync(join(tmpdir(), "unit-failure-cause-"));
  dirs.push(dir);
  const ledger = new CoverageLedger(join(dir, "db.sqlite"));
  const scan = ledger.createScan({ folder: "/r", label: "r", batchSize: 8, budgetUsd: 10 }, units.map((unit, batch) => ({ id: unit.id, kind: unit.kind, path: unit.path, startLine: unit.startLine, batch })));
  return { ledger, scan };
}

describe("unit failure cause in the coverage ledger", () => {
  it("shows attempt 2 when a stubbed transport reset recovers on the second try", async () => {
    const { ledger, scan } = openLedger();
    let calls = 0;
    await runBatches({
      batches, ledger, scanId: scan.id, budgetUsd: 10, deadline: Infinity, concurrency: 1, retries: 2, record, sleep: async () => {},
      run: async () => (++calls === 1 ? transient() : ok()),
    });
    const rows = ledger.unitResults(scan.id, "u0");
    expect(rows.map(row => [row.attempt, row.outcome, row.failureCause])).toEqual([
      [1, "failed", "provider_connection"],
      [2, "reviewed", undefined],
    ]);
    const text = coverageText(scan, ledger.units(scan.id), { results: rows });
    expect(text).toMatch(/u0 attempt 2: reviewed/);
    expect(text).toMatch(/u0 attempt 1: failed, provider_connection:/);
    expect(text).not.toMatch(/sk-abcdefghijklmnopqrstuvwxyz/);
    ledger.close();
  });

  it("shows the cause when a stubbed transport reset fails three times", async () => {
    const { ledger, scan } = openLedger();
    await runBatches({
      batches, ledger, scanId: scan.id, budgetUsd: 10, deadline: Infinity, concurrency: 1, retries: 2, record, sleep: async () => {},
      run: async () => transient(),
    });
    const rows = ledger.unitResults(scan.id, "u0");
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.attempt)).toEqual([1, 2, 3]);
    expect(rows.every(row => row.outcome === "failed" && row.failureCause === "provider_connection")).toBe(true);
    expect(rows.every(row => row.error && !row.error.includes("sk-abcdefghijklmnopqrstuvwxyz"))).toBe(true);
    const text = coverageText(scan, ledger.units(scan.id), { results: rows });
    expect(text).toMatch(/u0 attempt 3: failed, provider_connection:/);
    expect(text).not.toMatch(/sk-abcdefghijklmnopqrstuvwxyz/);
    ledger.close();
  });
});
