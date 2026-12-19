import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Finding } from "../shared/index.js";
import { osecDB } from "./database.js";
import { MemoryFindingsRecordStore, TRIAGE_COLUMNS, mergePublishedFinding, triagePatch, workflowPatch, type PulledEntry, type RecordRow } from "./findings-record.js";
import { RECORD_COPY_READ_ONLY } from "./repositories/record-repository.js";

let dir: string;
const finding = (id: string, extra: Partial<Finding> = {}): Finding => ({ id, templateId: "t", title: `Finding ${id}`, description: "Issue", severity: "high", category: "xss", status: "confirmed",
  timestamp: 1800000000000, fingerprint: `fp-${id}`, evidence: { request: "GET /", response: "200", analysis: "ok" }, ...extra } as Finding);
const open = (name: string) => new osecDB(join(dir, name));
const pick = (row: RecordRow | undefined) => Object.fromEntries(TRIAGE_COLUMNS.filter(key => !key.endsWith("At")).map(key => [key, row?.[key] ?? null]));

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-findings-record-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("local outbox", () => {
  it("is absent until a replica installs it, so single-node databases are unchanged", () => {
    const db = open("a.db");
    try {
      db.createScan({ target: "repo", depth: "quick", format: "json" }, "s1");
      expect(() => db.readRecordOutbox()).toThrow(/zero_ha_outbox/);
    } finally { db.close(); }
  });

  it("lists inserted and updated rows in the writer's transaction, once per row", () => {
    const db = open("a.db");
    try {
      db.installRecordOutbox();
      db.installRecordOutbox();
      db.createScan({ target: "repo", depth: "quick", format: "json" }, "s1");
      db.saveFinding("s1", finding("f1"));
      db.updateFindingStatus("f1", "verified");
      db.completeScan("s1", {});
      const outbox = db.readRecordOutbox();
      expect(outbox.maxSeq).toBeGreaterThan(0);
      expect(outbox.entries.filter(entry => entry.kind === "scan" || entry.kind === "finding").map(entry => `${entry.kind}:${entry.id}`)).toEqual(["scan:s1", "finding:f1"]);
      expect(outbox.entries.find(entry => entry.id === "f1")!.row).toMatchObject({ id: "f1", status: "verified", scanId: "s1" });
      // The case graph the finding updates goes with it.
      expect(outbox.entries.map(entry => entry.kind)).toEqual(expect.arrayContaining(["case", "work_item", "artifact"]));
      db.clearRecordOutbox(outbox.maxSeq);
      expect(db.readRecordOutbox()).toEqual({ maxSeq: 0, entries: [], deletes: [] });
      // A deleted row is listed by its key.
      const origin = db.recordOrigin();
      db.createScan({ target: "repo", depth: "quick", format: "json" }, "s2");
      db.clearRecordOutbox(db.readRecordOutbox().maxSeq);
      expect(db.deleteScan("s1")).toBe(true);
      const deleted = db.readRecordOutbox();
      expect(deleted.entries.map(entry => `${entry.kind}:${entry.id}`)).toEqual(["case:case:repo"]);
      expect(deleted.deletes).toEqual([{ kind: "scan", id: "s1" }, { kind: "finding", id: "f1" }]);
      db.installRecordOutbox();
      expect(db.recordOrigin()).toBe(origin);
    } finally { db.close(); }
  });

  it("pages everything a database holds for the first publish: scans with their findings and verdicts, then history", () => {
    const db = open("a.db");
    try {
      for (const scan of ["s1", "s2", "s3"]) { db.createScan({ target: "repo", depth: "quick", format: "json" }, scan); db.saveFinding(scan, finding(`f-${scan}`)); }
      db.addVerdict({ id: "v1", findingId: "f-s2", agentRole: "verifier", model: "m", verdict: "TRUE_POSITIVE", confidence: 1, reasoning: "r", timestamp: 1 } as never);
      db.appendFindingHistory({ fingerprint: "fp-f-s1", actor: "a", action: "open" });
      const first = db.readRecordPage(0, 2);
      expect(first.done).toBe(false);
      expect(first.entries.map(entry => `${entry.kind}:${entry.id}`)).toEqual(expect.arrayContaining(["scan:s1", "scan:s2", "finding:f-s1", "finding:f-s2"]));
      expect(first.entries.filter(entry => entry.kind === "verdict")).toHaveLength(1);
      const second = db.readRecordPage(first.lastRowid, 2);
      expect(second.done).toBe(true);
      expect([...new Set(second.entries.map(entry => entry.kind))]).toEqual(["scan", "finding", "history", "case", "work_item", "artifact"]);
    } finally { db.close(); }
  });
});

describe("read copy", () => {
  it("refuses every write except the pull, and keeps the cursor with the rows", () => {
    const source = open("a.db");
    const copy = open("copy.db");
    try {
      source.createScan({ target: "repo", depth: "quick", format: "json" }, "s1");
      source.saveFinding("s1", finding("f1"));
      copy.installRecordCopyGuard();
      expect(copy.recordCopyCursor()).toBe("0");
      const entries: PulledEntry[] = source.readRecordPage(0).entries.filter(entry => entry.kind === "scan" || entry.kind === "finding").map((entry, index) => ({ ...entry, seq: String(index + 1) }));
      // A column this build does not know (a newer replica's) is skipped.
      entries[1] = { ...entries[1]!, row: { ...entries[1]!.row, columnFromTheFuture: "x" } };
      expect(copy.applyRecordEntries(entries, "2")).toBe(2);
      expect(copy.recordCopyCursor()).toBe("2");
      expect(copy.getFinding("f1")).toMatchObject({ id: "f1", title: "Finding f1" });
      expect(() => copy.updateFindingTriage("f1", "accepted")).toThrow(RECORD_COPY_READ_ONLY);
      expect(() => copy.createScan({ target: "repo", depth: "quick", format: "json" }, "s2")).toThrow(RECORD_COPY_READ_ONLY);
      expect(copy.getFinding("f1")?.triageStatus).toBe("new");
      // Re-applying an entry updates it in place.
      copy.applyRecordEntries([{ ...entries[1]!, row: { ...entries[1]!.row, triageStatus: "accepted" }, seq: "3" }], "3");
      expect(copy.getFinding("f1")?.triageStatus).toBe("accepted");
      expect(copy.listFindings()).toHaveLength(1);
      // A tombstone removes the row; the guard still refuses a delete outside the pull.
      expect(() => copy.deleteScan("s1")).toThrow(RECORD_COPY_READ_ONLY);
      copy.applyRecordEntries([{ kind: "finding", id: "f1", row: { id: "f1" }, seq: "4", deleted: true }], "4");
      expect(copy.getFinding("f1")).toBeUndefined();
    } finally { source.close(); copy.close(); }
  });

  it("opens again after a restart with its guard and cursor in place", () => {
    const copy = open("copy.db");
    copy.installRecordCopyGuard();
    copy.applyRecordEntries([], "7");
    copy.close();
    const again = open("copy.db");
    try {
      again.installRecordCopyGuard();
      expect(again.recordCopyCursor()).toBe("7");
    } finally { again.close(); }
  });
});

describe("record rules match the local repositories", () => {
  function local(fn: (db: osecDB) => void): RecordRow {
    const db = open(`rules-${Math.random()}.db`);
    try {
      db.createScan({ target: "repo", depth: "quick", format: "json" }, "s1");
      db.saveFinding("s1", finding("f1", { fingerprint: "fp" }));
      db.saveFinding("s1", finding("f2", { fingerprint: "fp", timestamp: 1800000001000 }));
      fn(db);
      return db.getLatestFindingByFingerprint("fp") as RecordRow;
    } finally { db.close(); }
  }
  let base: RecordRow | undefined;
  const latest = () => (base ??= local(() => undefined));

  it.each([
    ["suppressed", "noise"], ["accepted", "fine"], ["new", undefined],
  ] as const)("triage %s", (status, note) => {
    const expected = local(db => db.updateFindingTriageByFingerprint("fp", status, note, { expiresAt: "2099-01-01T00:00:00.000Z", approver: "lead" }));
    const patched = { ...latest(), ...triagePatch(latest(), { triageStatus: status, triageNote: note, details: { expiresAt: "2099-01-01T00:00:00.000Z", approver: "lead" } }, "now") };
    expect(pick(patched)).toEqual(pick(expected));
  });

  it("undo of a dismissal reopens a cancelled finding", () => {
    const expected = local(db => { db.updateFindingTriageByFingerprint("fp", "suppressed", "x"); db.updateFindingTriageByFingerprint("fp", "new"); });
    const dismissed = { ...latest(), ...triagePatch(latest(), { triageStatus: "suppressed", triageNote: "x" }, "now") };
    expect(pick({ ...dismissed, ...triagePatch(dismissed, { triageStatus: "new" }, "now") })).toEqual(pick(expected));
  });

  it.each(["done", "cancelled", "in_progress"] as const)("workflow %s", status => {
    const expected = local(db => db.updateFindingWorkflowByFingerprint("fp", status, "sam"));
    expect(pick({ ...latest(), ...workflowPatch({ workflowStatus: status, workflowAssignee: "sam" }, "now") })).toEqual(pick(expected));
  });

  it("a new row of a known family takes its decision unless an acceptance lapsed", () => {
    const local = { id: "n", fingerprint: "fp", triageStatus: "new", workflowStatus: "backlog", title: "new title" };
    const family = { id: "o", fingerprint: "fp", triageStatus: "suppressed", triageNote: "noise", workflowStatus: "cancelled" };
    expect(mergePublishedFinding(local, undefined, family)).toMatchObject({ title: "new title", triageStatus: "suppressed", triageNote: "noise", workflowStatus: "cancelled" });
    const lapsed = { ...family, triageStatus: "accepted", triageExpiresAt: "2000-01-01T00:00:00.000Z" };
    expect(mergePublishedFinding(local, undefined, lapsed)).toMatchObject({ triageStatus: "new", workflowStatus: "backlog" });
    // A row the record already has keeps its decision whatever the publisher says.
    expect(mergePublishedFinding({ ...local, title: "edited" }, { ...family, id: "n" }, undefined)).toMatchObject({ title: "edited", triageStatus: "suppressed" });
  });
});

describe("MemoryFindingsRecordStore", () => {
  it("applies writers one at a time", async () => {
    const store = new MemoryFindingsRecordStore();
    await store.publish([{ kind: "scan", id: "s", row: { id: "s" } }, { kind: "finding", id: "f", row: { id: "f", scanId: "s", fingerprint: "fp", timestamp: 1, triageStatus: "new" } }]);
    const results = await Promise.all(["accepted", "suppressed"].map(status => store.triageFamily({ fingerprint: "fp", triageStatus: status as "accepted", history: ({ before }) => ({ actor: status, action: "accept", prevState: String(before.triageStatus), newState: status }) })));
    expect(results.map(result => result?.before.triageStatus)).toEqual(["new", "accepted"]);
    const pulled = await store.pull("0");
    expect(pulled.entries.filter(entry => entry.kind === "history").map(entry => [entry.row.prevState, entry.row.newState])).toEqual([["new", "accepted"], ["accepted", "suppressed"]]);
  });
});
