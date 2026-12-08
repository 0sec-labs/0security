import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { osecDB } from "../../storage/index.js";
import type { Finding } from "../../shared/index.js";
import type { ToolContext } from "../types.js";
import { updateFinding } from "./finding-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(triage?: { note: string }) {
  const dir = mkdtempSync(join(tmpdir(), "0-finding-update-")); dirs.push(dir);
  const db = new osecDB(join(dir, "0.db"));
  const scanId = db.createScan({ target: "repo", depth: "default", format: "json", runtime: "api", mode: "deep" });
  const finding: Finding = { id: randomUUID(), templateId: "manual", title: "SQL injection", description: "d", severity: "high", category: "sqli", status: "discovered",
    evidence: { request: "r", response: "x", analysis: "a" }, timestamp: Date.now(), ...(triage ? { triageNote: triage.note } : {}) };
  db.saveFinding(scanId, finding);
  return { db, finding, ctx: { findings: [finding] } as unknown as ToolContext };
}

describe("updateFinding rejection reason", () => {
  it("keeps the reason of a false-positive in the triage note and leaves the triage state alone", () => {
    const { db, finding, ctx } = setup();
    try {
      const result = updateFinding({ finding_id: finding.id, status: "false-positive", reason: "  The query is parameterized at db.ts:12.  " }, ctx, db);
      expect(result.success).toBe(true);
      const row = db.getFinding(finding.id)!;
      expect(row.status).toBe("false-positive");
      expect(row.triageNote).toBe("The query is parameterized at db.ts:12.");
      expect(row.triageStatus ?? "new").toBe("new");
    } finally { db.close(); }
  });

  it("stores no note without a reason, for another status, or over a note a person wrote", () => {
    const first = setup();
    try {
      updateFinding({ finding_id: first.finding.id, status: "false-positive" }, first.ctx, first.db);
      expect(first.db.getFinding(first.finding.id)!.triageNote ?? null).toBeNull();
      updateFinding({ finding_id: first.finding.id, status: "confirmed", reason: "why" }, first.ctx, first.db);
      expect(first.db.getFinding(first.finding.id)!.triageNote ?? null).toBeNull();
      first.db.setRejectionNote(first.finding.id, "person note");
      first.db.setRejectionNote(first.finding.id, "model note");
      expect(first.db.getFinding(first.finding.id)!.triageNote).toBe("person note");
    } finally { first.db.close(); }
  });
});
