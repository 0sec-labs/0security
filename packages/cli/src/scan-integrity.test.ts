import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { osecDB } from "@0/engine/storage";
import { withDatabaseIntegrity } from "./scan-integrity.js";
import { scanJson, type ScanOutcome } from "./scan-report.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-integrity-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const outcome = (extra: Partial<ScanOutcome> = {}): ScanOutcome => ({ target: "repo", threadId: "t1", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:01:00Z", budgetUsd: 1, budgetExhausted: false, failed: false, ...extra });

describe("database integrity at the end of a scan", () => {
  it("records an ok quick_check in the outcome and in report.json", () => {
    const path = join(temp(), "0.db");
    new osecDB(path).close();
    const checked = withDatabaseIntegrity(outcome(), path);
    expect(checked.databaseIntegrity).toEqual({ ok: true, check: "quick_check" });
    expect(scanJson(checked, []).databaseIntegrity).toEqual({ ok: true, check: "quick_check" });
  });
  it("records a failed check without throwing, and the report carries a warning", () => {
    const path = join(temp(), "0.db");
    writeFileSync(path, "this is not a database file at all, just text");
    const checked = withDatabaseIntegrity(outcome(), path);
    expect(checked.databaseIntegrity?.ok).toBe(false);
    expect(scanJson(checked, []).databaseIntegrity).toMatchObject({ ok: false, check: "quick_check" });
  });
  it("records nothing for a run that used no database", () => {
    const missing = join(temp(), "none.db");
    expect(withDatabaseIntegrity(outcome(), missing).databaseIntegrity).toBeUndefined();
    expect(withDatabaseIntegrity(outcome({ threadId: "none" }), missing).databaseIntegrity).toBeUndefined();
  });
});
