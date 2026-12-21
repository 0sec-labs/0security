import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@0/engine", () => ({
  readAutomaticLedger: (text?: string) => (text ? JSON.parse(text) : { seen: [] }),
}));

import { withTraceLedger } from "./redteam-trace-ledger.js";

const dirs: string[] = [];
function tempConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "trace-ledger-"));
  dirs.push(dir);
  return join(dir, "evals.yaml");
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("withTraceLedger window validation", () => {
  it("rejects traversal and separator window names", async () => {
    const config = tempConfig();
    for (const bad of ["../escape", "a/b", "a\\b", "..", ".", "", "win..1"]) {
      await expect(withTraceLedger(config, bad, async () => "ok")).rejects.toThrow(/Invalid trace ledger window name/);
    }
  });

  it("allows valid window names and persists ledger state", async () => {
    const config = tempConfig();
    const out = await withTraceLedger(config, "rule-1_2026-12-20", async (_state, save) => {
      save();
      return "saved";
    });
    expect(out).toBe("saved");
  });
});
