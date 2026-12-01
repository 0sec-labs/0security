import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Finding } from "../shared/index.js";
import { osecDB } from "./database.js";
import { createShimmedDatabase } from "./wasm-shim.js";
import { expandHeaderValue, headerEnvNames, parseFindingLiveVerification, validateReplayRecipe } from "./live-verification.js";

const recipe = validateReplayRecipe({ path: "/a?x=1", expect: { type: "status", equals: 200 } });
const live = { verdict: "confirmed" as const, reason: "held", target: "http://127.0.0.1:1", checkedAt: "2026-11-30T00:00:00.000Z", requests: 2 };

describe("finding live verification", () => {
  it("is stored next to the finding, merges recipe and verdict, and leaves the static verdict and status alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-db-live-"));
    const db = new osecDB(join(dir, "t.db"));
    try {
      const scanId = db.createScan({ target: "https://example.com", depth: "full" } as unknown as Parameters<typeof db.createScan>[0]);
      db.saveFinding(scanId, { id: "f-1", templateId: "t", title: "x", description: "d", severity: "high", category: "xss", status: "discovered", evidence: { request: "a", response: "b" }, timestamp: Date.now() } as Finding);
      db.setFindingModelVerification("f-1", { verdict: "true-positive", reasoning: "r", verifiedAt: "2026-11-30T00:00:00.000Z" });
      expect(db.getFindingLiveVerification("f-1")).toBeUndefined();
      db.setFindingLiveVerification("f-1", { recipe });
      db.setFindingLiveVerification("f-1", { live: { ...live, verdict: "not-reproduced" } });
      db.setFindingLiveVerification("f-1", { live });
      expect(db.getFindingLiveVerification("f-1")).toEqual({ recipe, live });
      expect(db.getFindingModelVerification("f-1")?.verdict).toBe("true-positive");
      const row = db.listFindings({ limit: 10 })[0]!;
      expect([row.severity, row.status]).toEqual(["high", "discovered"]);
      expect(() => db.setFindingLiveVerification("missing", { recipe })).toThrow(/not found/);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("reads unusable stored text as absent and a bad part without hiding the good one", () => {
    expect(parseFindingLiveVerification("nope")).toBeUndefined();
    expect(parseFindingLiveVerification(JSON.stringify({ recipe: { method: "POST", path: "/a" }, live }))).toEqual({ live });
  });

  it("migrates a database from before the column existed: additive, idempotent, old rows untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-live-legacy-"));
    try {
      const path = join(dir, "legacy.db");
      const legacy = createShimmedDatabase(path);
      legacy.exec(`
        CREATE TABLE scans (id TEXT PRIMARY KEY, target TEXT NOT NULL, depth TEXT NOT NULL, runtime TEXT NOT NULL DEFAULT 'api', mode TEXT NOT NULL DEFAULT 'probe', status TEXT NOT NULL DEFAULT 'running', startedAt TEXT NOT NULL, completedAt TEXT, durationMs INTEGER, summary TEXT);
        CREATE TABLE findings (id TEXT PRIMARY KEY, scanId TEXT NOT NULL REFERENCES scans(id), templateId TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, severity TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'discovered', fingerprint TEXT, evidenceRequest TEXT NOT NULL, evidenceResponse TEXT NOT NULL, evidenceAnalysis TEXT, timestamp INTEGER NOT NULL, modelVerification TEXT);
        INSERT INTO scans (id, target, depth, startedAt) VALUES ('s', 'https://example.com', 'full', '2026-01-01T00:00:00.000Z');
        INSERT INTO findings (id, scanId, templateId, title, description, severity, category, evidenceRequest, evidenceResponse, timestamp, modelVerification) VALUES ('old', 's', 't', 'Old', 'd', 'high', 'xss', 'req', 'res', 1, '{"verdict":"true-positive","reasoning":"r","verifiedAt":"2026-01-01T00:00:00.000Z"}');
      `);
      legacy.close();
      for (let round = 0; round < 2; round++) {
        const db = new osecDB(path);
        try {
          const columns = (db as unknown as { sqlite: { prepare(q: string): { all(): Array<{ name: string }> } } }).sqlite.prepare("PRAGMA table_info(findings)").all().map(c => c.name);
          expect(columns.filter(c => c === "liveVerification")).toHaveLength(1);
          expect(db.getFindingModelVerification("old")?.verdict).toBe("true-positive");
          if (round === 0) {
            expect(db.getFindingLiveVerification("old")).toBeUndefined();
            db.setFindingLiveVerification("old", { recipe });
          } else {
            expect(db.getFindingLiveVerification("old")).toEqual({ recipe });
          }
        } finally { db.close(); }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("header environment references", () => {
  const withHeader = (name: string, value: string) => () => validateReplayRecipe({ path: "/a", expect: { type: "status", equals: 200 }, headers: { [name]: value } });
  it("finds and expands references, whole or embedded", () => {
    expect(headerEnvNames("Bearer $ZERO_LIVE_TOKEN")).toEqual(["ZERO_LIVE_TOKEN"]);
    expect(headerEnvNames("a=${X_1}; b=$Y")).toEqual(["X_1", "Y"]);
    expect(headerEnvNames("cost $5 and $")).toEqual([]);
    expect(expandHeaderValue("Bearer ${T}-$U", name => ({ T: "t", U: "u" })[name]!)).toBe("Bearer t-u");
  });
  it("accepts a credential header only as a reference with a short label around it", () => {
    for (const ok of ["$T", "${T}", "Bearer $T", "Bearer ${T}", "sid=$A; csrf=$B", "$A:$B"]) expect(withHeader("Authorization", ok), ok).not.toThrow();
    for (const bad of ["Bearer abc", "abc", "abc$T", "Bearer abc $T", "$T abc", "Bearer $", ""]) expect(withHeader("Authorization", bad), bad).toThrow(/environment reference/);
    // Other headers may carry any printable literal.
    expect(withHeader("X-Trace", "Bearer abc")).not.toThrow();
  });
});
