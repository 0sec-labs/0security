// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// The free chain helpers are replaced by small fakes: this checks the paid orchestration only.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditRequestError, buildAuditProofExport, pruneAuditWithArchive, type AuditChainSource } from "./chain.js";

type Row = { id: number };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fake(ids: number[], opts: { badArchive?: boolean } = {}) {
  const removed: number[][] = [];
  const source: AuditChainSource<Row, null> = {
    queryRows: () => ids.map(id => ({ id })),
    formatFile: (rows, at) => `${rows.map(r => r.id).join(",")}|${at}\n${JSON.stringify({ rows: rows.length, headHash: rows.length ? "h" : null })}\n`,
    checkFile: () => opts.badArchive ? { ok: false, firstBreak: { reason: "bad" } } : { ok: true, firstBreak: null },
    planPrune: () => ids.map(id => ({ id })),
    pruneLog: (_b, archive) => { const rows = ids.map(id => ({ id })); archive(rows); removed.push(ids); return { pruned: rows.length, throughId: rows.at(-1)!.id, throughHash: "h" }; },
  };
  return { source, removed };
}
const allow = () => null;
const deny = () => "needs an enterprise license";
const base = { format: "ndjson", follow: false, hasTypeFilter: false, range: {}, createdAt: "2026-02-10T00:00:00.000Z" };

describe("buildAuditProofExport", () => {
  it("checks the license first, then the options", () => {
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, format: "cef", refusal: deny })).toThrow("needs an enterprise license");
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, format: "cef", refusal: allow })).toThrow(AuditRequestError);
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, follow: true, refusal: allow })).toThrow(/unbroken/);
  });
  it("refuses a range with a gap and builds an unbroken one", () => {
    expect(() => buildAuditProofExport(fake([1, 3]).source, null, { ...base, refusal: allow })).toThrow(/not one unbroken run/);
    expect(buildAuditProofExport(fake([4, 5]).source, null, { ...base, refusal: allow })).toMatchObject({ rows: 2, headHash: "h" });
  });
  it("uses the real license check by default and refuses an unlicensed install", () => {
    expect(() => buildAuditProofExport(fake([1]).source, null, base)).toThrow(AuditRequestError);
  });
});

describe("pruneAuditWithArchive", () => {
  const now = () => new Date("2026-02-10T00:00:00.000Z");
  const parseTime = (v: string) => { if (v === "bad") throw new Error("Invalid time."); return "2026-01-05T00:00:00.000Z"; };
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "ent-prune-")); dirs.push(d); return d; };

  it("is refused without the license and removes nothing", () => {
    const f = fake([1, 2]);
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive: join(dir(), "a"), yes: true, parseTime, now, refusal: deny })).toThrow("needs an enterprise license");
    expect(f.removed).toEqual([]);
  });
  it("only reports without yes, and writes an archive with yes", () => {
    const archive = join(dir(), "a.ndjson");
    const f = fake([1, 2]);
    expect(pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, parseTime, now, refusal: allow }).kind).toBe("plan");
    expect(existsSync(archive)).toBe(false);
    expect(pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, yes: true, parseTime, now, refusal: allow })).toMatchObject({ kind: "done", pruned: 2, throughId: 2 });
    expect(readFileSync(archive, "utf8")).toContain("1,2|2026-02-10T00:00:00.000Z");
  });
  it("never overwrites an archive and keeps the events when it does not verify", () => {
    const archive = join(dir(), "a.ndjson");
    writeFileSync(archive, "x");
    expect(() => pruneAuditWithArchive(fake([1]).source, null, { olderThan: "1d", archive, yes: true, parseTime, now, refusal: allow })).toThrow(/already exists/);
    const bad = fake([1], { badArchive: true });
    bad.source.pruneLog = (_b, archiveFn) => { archiveFn([{ id: 1 }]); return { pruned: 1, throughId: 1, throughHash: "h" }; };
    expect(() => pruneAuditWithArchive(bad.source, null, { olderThan: "1d", archive: join(dir(), "b"), yes: true, parseTime, now, refusal: allow })).toThrow(/did not verify/);
  });
  it("needs both options and a valid time", () => {
    const f = fake([1]);
    expect(() => pruneAuditWithArchive(f.source, null, { archive: "a", parseTime, now, refusal: allow })).toThrow(/--older-than/);
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "1d", parseTime, now, refusal: allow })).toThrow(/--archive/);
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "bad", archive: "a", parseTime, now, refusal: allow })).toThrow("Invalid time.");
  });
});
