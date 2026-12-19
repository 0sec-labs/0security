import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "@0/engine/shared";
import { osecDB, type FindingModelVerification } from "@0/engine/storage";
import { expect, it } from "vitest";
import { defaultVerifyDeps } from "../verify.js";

const record: FindingModelVerification = { verdict: "false-positive", reasoning: "A control is present at guard.ts:2.",
  control: "guard.ts:2", confidence: "high", claimMatchesCode: true, verifiedAt: "2026-12-08T00:00:00Z",
  sourceHead: "a".repeat(40), sourceScope: "repository-source" };

it.each(["applied", "stale source", "stale before commit", "concurrent verdict", "high severity family"] as const)(
  "persists bounded verification and suppression atomically (%s)", async mode => {
    const root = mkdtempSync(join(tmpdir(), "verify-apply-db-"));
    const path = join(root, "findings.db");
    try {
      const db = new osecDB(path);
      let candidate: ReturnType<typeof defaultVerifyDeps.loadCandidates>[number];
      try {
        const scanId = db.createScan({ target: root, depth: "deep", format: "json" });
        const make = (id: string, severity: "medium" | "high"): Finding => ({ id, templateId: id, title: id, description: "Example claim",
          severity, category: "xss", status: "discovered", fingerprint: "fp", evidence: { request: "", response: "" }, timestamp: Date.now() } as Finding);
        db.saveFinding(scanId, make("target", "medium"));
        db.saveFinding(scanId, make("related", mode === "high severity family" ? "high" : "medium"));
        candidate = defaultVerifyDeps.loadCandidates(path).find(row => row.id === "target")!;
        if (mode === "concurrent verdict") db.setFindingModelVerification(candidate.id, { ...record, verdict: "uncertain" });
      } finally { db.close(); }
      let sourceReads = 0;
      const reason = await defaultVerifyDeps.saveAndSuppress!(candidate, record, "Pinned control", () => {
        sourceReads++;
        return mode !== "stale source" && (mode !== "stale before commit" || sourceReads === 1);
      });
      const reopened = new osecDB(path);
      try {
        if (mode === "applied") {
          expect(reason).toBeUndefined();
          expect(reopened.getFindingModelVerification("target")).toMatchObject({ ...record, applied: true });
          for (const id of ["target", "related"]) expect(reopened.getFinding(id)).toMatchObject({ triageStatus: "suppressed" });
        } else {
          expect(reason).toMatch(mode === "high severity family" ? /high or critical/ : mode === "concurrent verdict" ? /finding changed/ : /source is no longer/);
          for (const id of ["target", "related"]) expect(reopened.getFinding(id)).toMatchObject({ triageStatus: "new" });
          const verdict = reopened.getFindingModelVerification("target");
          expect(verdict?.applied).toBeUndefined();
          if (mode === "concurrent verdict") expect(verdict?.verdict).toBe("uncertain");
          else if (mode === "stale before commit") expect(verdict).toBeUndefined();
          else expect(verdict).toMatchObject(record);
        }
      } finally { reopened.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  },
);
