// One contract for the shared findings record, run against the in-memory store and PostgreSQL.
import { describe, expect, it } from "vitest";
import type { FindingsRecordStore, RecordEntry, RecordRow } from "@0/engine/storage";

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
  const rows = new Map<string, RecordRow>();
  let cursor = "0";
  for (;;) {
    const page = await store.pull(cursor, 2);
    for (const entry of page.entries) rows.set(`${entry.kind}:${entry.id}`, entry.row);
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
  });
}
