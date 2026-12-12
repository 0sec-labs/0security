import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { osecDB } from "./database.js";
import type { Finding } from "../shared/index.js";

let dir: string;
let db: osecDB;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fx-db-")); db = new osecDB(join(dir, "o.db")); });
afterEach(() => { db.close(); });

const finding = (n: number, fingerprint = `fx:${n}`): Finding => ({
  id: `up-${fingerprint}`, fingerprint, templateId: "rule/x", title: `Finding ${n}`, description: "d", category: "injection", severity: "high",
  evidence: { request: "a.ts:1", response: "", analysis: "" }, timestamp: Date.now(), status: "discovered", triageStatus: "new", workflowStatus: "backlog",
} as Finding);
const upload = (scanId: string, repo: string, findings: Finding[]) => db.ingestFindings({ scanId, digest: scanId, repo, source: "ci", actor: "key:ci", format: "sarif", findings });

describe("ingestFindings", () => {
  it("stores findings with repo and source, and an open history row", () => {
    expect(upload("fx-1", "acme/api", [finding(1), finding(2)])).toMatchObject({ created: 2, known: 0, alreadyImported: false });
    const rows = db.listOrgFindings();
    expect(rows.map(r => [r.repo, r.source])).toEqual([["acme/api", "ci"], ["acme/api", "ci"]]);
    expect(db.listFindingHistory("fx:1")).toEqual([expect.objectContaining({ action: "open", actor: "key:ci", repo: "acme/api" })]);
  });

  it("is idempotent: the same upload and the same fingerprints add nothing", () => {
    upload("fx-1", "acme/api", [finding(1)]);
    expect(upload("fx-1", "acme/api", [finding(1)])).toMatchObject({ alreadyImported: true, created: 0 });
    expect(upload("fx-2", "acme/api", [finding(1), finding(2)])).toMatchObject({ created: 1, known: 1 });
    expect(db.listOrgFindings()).toHaveLength(2);
    expect(db.listFindingHistory("fx:1")).toHaveLength(1);
  });

  it("reports new fingerprints and severity changes, and the stored severity follows the newest upload", () => {
    expect(upload("fx-1", "acme/api", [finding(1), finding(2)])).toMatchObject({ createdFingerprints: ["fx:1", "fx:2"], severityChanges: [] });
    const lowered = { ...finding(1), id: "up-fx:1-b", severity: "low" } as Finding;
    expect(upload("fx-2", "acme/api", [lowered, finding(2), finding(3)])).toMatchObject({ createdFingerprints: ["fx:3"], severityChanges: [{ fingerprint: "fx:1", from: "high", to: "low" }] });
    expect(db.listOrgFindings().find(r => r.fingerprint === "fx:1")?.severity).toBe("low");
    expect(upload("fx-3", "acme/api", [lowered])).toMatchObject({ severityChanges: [] });
  });

  it("keeps the same fingerprint in two repositories apart and filters by repository", () => {
    upload("fx-1", "acme/api", [finding(1)]);
    upload("fx-2", "acme/web", [finding(2)]);
    expect(db.listOrgFindings({ repo: "acme/web" }).map(r => r.repo)).toEqual(["acme/web"]);
    expect(db.listOrgFindings()).toHaveLength(2);
  });

  it("leaves findings that were not ingested out of the org view", () => {
    const scan = db.createScan({ target: "https://t.example", depth: "quick", format: "json" } as never);
    db.saveFinding(scan, finding(9, "local-9"));
    expect(db.listOrgFindings()).toEqual([]);
    expect(db.repoOfFingerprint("local-9")).toBeNull();
  });
});

describe("finding_history", () => {
  it("is append-only", () => {
    const id = db.appendFindingHistory({ fingerprint: "fx:1", actor: "u", action: "suppress", reason: "why not" });
    expect(db.listFindingHistory("fx:1")).toEqual([expect.objectContaining({ id, reason: "why not" })]);
    const sqlite = (db as unknown as { sqlite: { prepare(s: string): { run(...a: unknown[]): unknown } } }).sqlite;
    expect(() => sqlite.prepare("UPDATE finding_history SET actor = 'x'").run()).toThrow(/append-only/);
    expect(() => sqlite.prepare("DELETE FROM finding_history").run()).toThrow(/append-only/);
  });
});

describe("delete and retention", () => {
  const sqlite = () => (db as unknown as { sqlite: { prepare(s: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } } }).sqlite;
  const day = 86_400_000;
  const old = (n: number, ageDays: number): Finding => ({ ...finding(n), timestamp: Date.now() - ageDays * day } as Finding);

  it("deletes one ingested finding family and keeps the rest and the history", () => {
    upload("fx-1", "acme/api", [finding(1), finding(2)]);
    const target = db.listOrgFindings().find(row => row.fingerprint === "fx:1")!;
    expect(db.deleteIngestedFinding(target.id)).toMatchObject({ fingerprint: "fx:1", repo: "acme/api", findings: 1, families: 1 });
    expect(db.listOrgFindings().map(row => row.fingerprint)).toEqual(["fx:2"]);
    expect(db.ingestedFinding(target.id)).toBeNull();
    expect(db.deleteIngestedFinding(target.id)).toBeNull();
    expect(db.listFindingHistory("fx:1")).toHaveLength(1);
  });

  it("does not delete a finding that a local scan saved", () => {
    const scan = db.createScan({ target: "https://t.example", depth: "quick", format: "json" } as never);
    db.saveFinding(scan, finding(9, "local-9"));
    expect(db.deleteIngestedFinding("up-local-9")).toBeNull();
    expect(db.getFinding("up-local-9")).toBeTruthy();
  });

  it("deletes every finding and upload of one repository only", () => {
    upload("fx-1", "acme/api", [finding(1), finding(2)]);
    upload("fx-2", "acme/web", [{ ...finding(3), id: "up-web-3" } as Finding]);
    expect(db.deleteIngestedRepo("acme/api")).toEqual({ findings: 2, families: 2, uploads: 1 });
    expect(db.listOrgFindings().map(row => row.repo)).toEqual(["acme/web"]);
    expect(db.listRecentFindingsUploads().map(row => row.repo)).toEqual(["acme/web"]);
    expect(db.deleteIngestedRepo("acme/api")).toEqual({ findings: 0, families: 0, uploads: 0 });
  });

  it("prunes families last seen before the cutoff and the uploads nothing refers to", () => {
    upload("fx-1", "acme/api", [old(1, 40), old(2, 40)]);
    upload("fx-2", "acme/api", [old(3, 1)]);
    sqlite().prepare("UPDATE scans SET completedAt = ? WHERE id = 'fx-1'").run(new Date(Date.now() - 40 * day).toISOString());
    expect(db.pruneIngestedFindings(Date.now() - 30 * day)).toEqual({ findings: 2, families: 2, uploads: 1 });
    expect(db.listOrgFindings().map(row => row.fingerprint)).toEqual(["fx:3"]);
    expect(db.listRecentFindingsUploads().map(row => row.id)).toEqual(["fx-2"]);
  });

  it("keeps a family that a newer upload still reports", () => {
    upload("fx-1", "acme/api", [old(1, 40)]);
    upload("fx-2", "acme/api", [{ ...finding(1), id: "up-fx:1-again" } as Finding]);
    expect(db.pruneIngestedFindings(Date.now() - 30 * day)).toMatchObject({ findings: 0, families: 0 });
    expect(db.listOrgFindings()).toHaveLength(1);
  });
});
