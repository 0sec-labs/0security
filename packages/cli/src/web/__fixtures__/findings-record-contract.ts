// One contract for the shared findings record, run against the in-memory store and PostgreSQL.
import { describe, expect, it } from "vitest";
import type { FindingsRecordStore, PulledEntry, RecordEntry, RecordRow } from "@0/engine/storage";

export interface FindingsRecordHarness {
  /** Two handles on one record, as two replicas would have. */
  open(): Promise<{ a: FindingsRecordStore; b: FindingsRecordStore; close(): Promise<void> }>;
}

const scan = (id: string): RecordEntry => ({ kind: "scan", id, row: { id, target: "repo", status: "completed", startedAt: "2026-12-19T00:00:00.000Z" } });
const finding = (id: string, scanId: string, fingerprint: string, extra: RecordRow = {}): RecordEntry => ({
  kind: "finding", id,
  row: { id, scanId, fingerprint, title: `Finding ${id}`, severity: "high", timestamp: 1_800_000_000_000, triageStatus: "new", triageNote: null, workflowStatus: "backlog", evidenceResponse: "body", ...extra },
});

async function all(store: FindingsRecordStore): Promise<Map<string, RecordRow>> {
  return new Map([...(await pulled(store))].flatMap(([key, entry]) => entry.deleted ? [] : [[key, entry.row] as const]));
}

/** The newest entry per key, tombstones included. */
async function pulled(store: FindingsRecordStore): Promise<Map<string, PulledEntry>> {
  const rows = new Map<string, PulledEntry>();
  let cursor = "0";
  for (;;) {
    const page = await store.pull(cursor, 2);
    for (const entry of page.entries) rows.set(`${entry.kind}:${entry.id}`, entry);
    if (page.entries.length === 0) return rows;
    expect(BigInt(page.cursor)).toBeGreaterThan(BigInt(cursor));
    cursor = page.cursor;
  }
}

export function findingsRecordContract(name: string, harness: () => Promise<FindingsRecordHarness>, skip = false): void {
  const suite = skip ? describe.skip : describe;
  suite(`FindingsRecordStore contract: ${name}`, () => {
    const each = async (fn: (a: FindingsRecordStore, b: FindingsRecordStore) => Promise<void>) => {
      const opened = await (await harness()).open();
      try { await fn(opened.a, opened.b); } finally { await opened.close(); }
    };

    it("publishes a scan with its findings, visible to the other handle", () => each(async (a, b) => {
      expect(await a.publish([scan("s1"), finding("f1", "s1", "fp1"), finding("f2", "s1", "fp2")])).toBe(3);
      const rows = await all(b);
      expect([...rows.keys()].sort()).toEqual(["finding:f1", "finding:f2", "scan:s1"]);
      expect(rows.get("finding:f1")).toMatchObject({ id: "f1", scanId: "s1", title: "Finding f1" });
    }));

    it("is idempotent: publishing the same rows again changes nothing and moves no cursor", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp1")]);
      const { cursor } = await b.pull("0");
      expect(await a.publish([scan("s1"), finding("f1", "s1", "fp1")])).toBe(0);
      expect((await b.pull(cursor)).entries).toEqual([]);
      expect(await a.publish([finding("f1", "s1", "fp1", { title: "Edited" })])).toBe(1);
      const next = await b.pull(cursor);
      expect(next.entries.map(entry => entry.row.title)).toEqual(["Edited"]);
    }));

    it("keeps NUL characters and nested values of captured evidence", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp1", { evidenceResponse: "bin\u0000ary", score: 7.5, layerVerdicts: null })]);
      expect((await all(b)).get("finding:f1")).toMatchObject({ evidenceResponse: "bin\u0000ary", score: 7.5, layerVerdicts: null });
    }));

    it("a triage decision reaches every row of the family; a later publish never undoes it", () => each(async (a, b) => {
      await a.publish([scan("s1"), scan("s2"), finding("f1", "s1", "fp"), finding("f2", "s2", "fp", { timestamp: 1_800_000_001_000 })]);
      const change = await b.triageFamily({ fingerprint: "fp", triageStatus: "suppressed", triageNote: "test fixture" });
      expect(change).toMatchObject({ rows: 2, before: { id: "f2", triageStatus: "new" }, after: { id: "f2", triageStatus: "suppressed", workflowStatus: "cancelled" } });
      // Replica A still has the old decision locally and publishes its rows again, with a content change.
      await a.publish([finding("f1", "s1", "fp", { title: "Re-saved" }), finding("f2", "s2", "fp", { timestamp: 1_800_000_001_000 })]);
      const rows = await all(a);
      expect(rows.get("finding:f1")).toMatchObject({ title: "Re-saved", triageStatus: "suppressed", triageNote: "test fixture", workflowStatus: "cancelled" });
      expect(rows.get("finding:f2")).toMatchObject({ triageStatus: "suppressed" });
      // A new scan of the same family takes the family's decision.
      await a.publish([scan("s3"), finding("f3", "s3", "fp", { timestamp: 1_800_000_002_000 })]);
      expect((await all(b)).get("finding:f3")).toMatchObject({ triageStatus: "suppressed", workflowStatus: "cancelled" });
    }));

    it("workflow changes set triage the way the local repository does", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp")]);
      const change = await b.workflowFamily({ fingerprint: "fp", workflowStatus: "done", workflowAssignee: "sam" });
      expect(change?.after).toMatchObject({ workflowStatus: "done", workflowAssignee: "sam", triageStatus: "accepted" });
      expect(await a.triageFamily({ fingerprint: "unknown", triageStatus: "accepted" })).toBeNull();
    }));

    it("writes the history row with the change, and concurrent decisions apply one after the other", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp", { repo: "acme/app", source: "ci" })]);
      const decide = (store: FindingsRecordStore, status: "accepted" | "suppressed") => store.triageFamily({
        fingerprint: "fp", triageStatus: status, triageNote: status,
        history: ({ before, labels }) => ({ actor: status, action: status === "accepted" ? "accept" : "suppress", prevState: String(before.triageStatus), newState: status, repo: labels?.repo ?? null, source: labels?.source ?? null }),
      });
      const results = await Promise.all(Array.from({ length: 6 }, (_, index) => decide(index % 2 ? a : b, index % 2 ? "accepted" : "suppressed")));
      expect(results.every(Boolean)).toBe(true);
      const rows = await all(a);
      const history = [...rows.values()].filter(row => row.actor !== undefined).sort((x, y) => String(x.ts).localeCompare(String(y.ts)));
      expect(history).toHaveLength(6);
      expect(history.every(row => row.repo === "acme/app" && row.source === "ci")).toBe(true);
      // Each decision saw the one before it: the states read before are "new" plus every state written, except the last one.
      const final = String(rows.get("finding:f1")!.triageStatus);
      const befores = results.map(result => String(result!.before.triageStatus)).sort();
      const written = results.map(result => String(result!.after.triageStatus));
      written.splice(written.indexOf(final), 1);
      expect(befores).toEqual(["new", ...written].sort());
      expect(history.map(row => String(row.prevState)).sort()).toEqual(befores);
    }));

    it("concurrent publishes of one new family from two replicas keep every row and one decision", () => each(async (a, b) => {
      await a.publish([scan("s0"), finding("f0", "s0", "fp")]);
      await a.triageFamily({ fingerprint: "fp", triageStatus: "accepted", triageNote: "ok" });
      await Promise.all([
        a.publish([scan("sa"), finding("fa", "sa", "fp", { timestamp: 1_800_000_005_000 })]),
        b.publish([scan("sb"), finding("fb", "sb", "fp", { timestamp: 1_800_000_006_000 })]),
        b.triageFamily({ fingerprint: "fp", triageStatus: "suppressed", triageNote: "noise" }),
      ]);
      const findings = [...(await all(b)).values()].filter(row => row.fingerprint === "fp");
      expect(findings.map(row => row.id).sort()).toEqual(["f0", "fa", "fb"]);
      // Whatever the order, every row ends with the same decision.
      expect(new Set(findings.map(row => `${row.triageStatus}:${row.triageNote}`)).size).toBe(1);
    }));
    it("a row deleted through the record stays deleted when the database that held it publishes it again", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp1", { repo: "acme/app" }), finding("f2", "s1", "fp2")], { origin: "main:replica-a" });
      await b.transact(async tx => {
        const rows = await tx.select("finding", "repo", ["acme/app"]);
        return { upserts: [], deletes: rows.map(row => ({ kind: "finding" as const, id: String(row.id) })), result: rows.length };
      });
      const entry = (await pulled(a)).get("finding:f1")!;
      expect(entry).toMatchObject({ deleted: true, row: { id: "f1" } });
      expect(entry.row.title).toBeUndefined();
      // Replica A restarts and publishes everything its database holds.
      expect(await a.publish([scan("s1"), finding("f1", "s1", "fp1", { repo: "acme/app" }), finding("f2", "s1", "fp2")], { origin: "main:replica-a" })).toBe(0);
      expect([...(await all(b)).keys()].sort()).toEqual(["finding:f2", "scan:s1"]);
      // Rows the transaction selects are live ones only.
      expect(await b.transact(async tx => ({ upserts: [], deletes: [], result: (await tx.select("finding", "fingerprint", ["fp1"])).length }))).toBe(0);
      // An upload through the record may store the id again.
      await b.transact(() => ({ upserts: [finding("f1", "s1", "fp1", { title: "Uploaded again" })], deletes: [], result: null }));
      expect((await all(a)).get("finding:f1")).toMatchObject({ title: "Uploaded again" });
    }));

    it("a database's own delete removes only rows it published last, and a later insert brings them back", () => each(async (a, b) => {
      const caseRow = (title: string): RecordEntry => ({ kind: "case", id: "case:x", row: { id: "case:x", target: "x", status: title } });
      await a.publish([caseRow("from-a")], { origin: "main:replica-a" });
      await b.publish([caseRow("from-b")], { origin: "run:replica-b-run1" });
      expect(await a.publish([], { origin: "main:replica-a", deletes: [{ kind: "case", id: "case:x" }] })).toBe(0);
      expect((await pulled(a)).get("case:case:x")).toMatchObject({ row: { status: "from-b" }, scope: "run" });
      expect(await b.publish([], { origin: "run:replica-b-run1", deletes: [{ kind: "case", id: "case:x" }] })).toBe(1);
      expect((await pulled(a)).get("case:case:x")?.deleted).toBe(true);
      await b.publish([caseRow("again")], { origin: "run:replica-b-run1" });
      expect((await pulled(a)).get("case:case:x")).toMatchObject({ row: { status: "again" } });
      expect((await pulled(a)).get("case:case:x")?.deleted).toBeUndefined();
    }));

    it("retiring a reset database deletes what it published and keeps it from coming back", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp1")], { origin: "main:old-db" });
      await b.publish([scan("s2"), finding("f2", "s2", "fp2")], { origin: "main:replica-b" });
      expect(await b.retireOrigin("main:old-db")).toBe(2);
      expect([...(await all(a)).keys()].sort()).toEqual(["finding:f2", "scan:s2"]);
      expect(await a.publish([scan("s1")], { origin: "main:old-db" })).toBe(0);
      // The new database at that path has a new origin; a row with a reused id from it is new.
      expect(await a.publish([scan("s1")], { origin: "main:new-db" })).toBe(1);
      await expect(a.retireOrigin("not an origin")).rejects.toThrow(/origin/);
    }));

    it("an edit through the record keeps its columns when the owning database publishes the row again", () => each(async (a, b) => {
      await a.publish([scan("s1"), finding("f1", "s1", "fp1", { impactAssessment: null })], { origin: "main:replica-a" });
      await b.transact(async tx => {
        const [row] = await tx.select("finding", "id", ["f1"]);
        return { upserts: [{ kind: "finding" as const, id: "f1", row: { ...row!, impactAssessment: "{\"tier\":\"high\"}" } }], deletes: [], result: null };
      });
      await a.publish([finding("f1", "s1", "fp1", { impactAssessment: null, status: "verified" })], { origin: "main:replica-a" });
      expect((await all(b)).get("finding:f1")).toMatchObject({ impactAssessment: "{\"tier\":\"high\"}", status: "verified" });
      // Still the publisher's row: its own delete removes it.
      await a.publish([], { origin: "main:replica-a", deletes: [{ kind: "finding", id: "f1" }] });
      expect((await all(b)).has("finding:f1")).toBe(false);
    }));

    it("transactions run one at a time, so a check and the write it decides are never split", () => each(async (a, b) => {
      // Two replicas store the same upload at once: each checks whether the family is known and stores it when not.
      const upload = (store: FindingsRecordStore, id: string) => store.transact(async tx => {
        const known = await tx.select("finding", "fingerprint", ["fx:1"]);
        await new Promise(done => setTimeout(done, 20));
        return known.length ? { upserts: [], deletes: [], result: "known" } : { upserts: [finding(id, "u1", "fx:1")], deletes: [], result: "created" };
      });
      const results = await Promise.all([upload(a, "fa"), upload(b, "fb"), upload(a, "fc"), upload(b, "fd")]);
      expect(results.filter(result => result === "created")).toHaveLength(1);
      expect([...(await all(a)).values()].filter(row => row.fingerprint === "fx:1")).toHaveLength(1);
    }));

    it("shares scan events, cases, work items and artifacts; events never change once written", () => each(async (a, b) => {
      await a.publish([
        scan("s1"),
        { kind: "case", id: "case:repo", row: { id: "case:repo", target: "repo", latestScanId: "s1", status: "open" } },
        { kind: "event", id: "e1", row: { id: "e1", scanId: "s1", stage: "attack", eventType: "started", payload: "{}", timestamp: 1 } },
        { kind: "work_item", id: "fp:poc_build", row: { id: "fp:poc_build", caseId: "case:repo", findingFingerprint: "fp", kind: "poc_build", status: "todo" } },
        { kind: "artifact", id: "fp:request", row: { id: "fp:request", caseId: "case:repo", findingFingerprint: "fp", kind: "request", label: "Exploit request" } },
      ], { origin: "main:replica-a" });
      await a.publish([{ kind: "event", id: "e1", row: { id: "e1", scanId: "s1", stage: "changed", eventType: "started", payload: "{}", timestamp: 1 } }], { origin: "main:replica-a" });
      const rows = await all(b);
      expect([...rows.keys()].sort()).toEqual(["artifact:fp:request", "case:case:repo", "event:e1", "scan:s1", "work_item:fp:poc_build"]);
      expect(rows.get("event:e1")).toMatchObject({ stage: "attack" });
      expect(await b.transact(async tx => ({ upserts: [], deletes: [], result: (await tx.select("work_item", "findingFingerprint", ["fp"])).map(row => row.id) }))).toEqual(["fp:poc_build"]);
    }));
  });
}
