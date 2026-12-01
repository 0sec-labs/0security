// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// The free chain helpers are replaced by small fakes: this checks the paid orchestration only.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditRequestError, buildAuditProofExport, pruneAuditWithArchive, type AuditChainSource } from "./chain.js";

// Licenses are real signed tokens made with a throwaway key. The license module is mocked only so that this key is
// trusted next to the production keys; the audit functions take no license decision from their caller.
const { pair, testKeys } = await vi.hoisted(async () => {
  const { generateKeyPairSync: gen } = await import("node:crypto");
  const made = gen("ed25519");
  return { pair: made, testKeys: { tk: made.publicKey.export({ type: "spki", format: "der" }).toString("base64") } };
});
vi.mock("../license.js", async importOriginal => {
  const real = await importOriginal<typeof import("../license.js")>();
  return { ...real, PRODUCTION_PUBLIC_KEYS: { ...real.PRODUCTION_PUBLIC_KEYS, ...testKeys } };
});

const DAY = 86_400_000;
function license(features: string[], expiresInDays: number): string {
  const bytes = Buffer.from(JSON.stringify({ v: 1, id: "lic_chain", customer: "Test", seats: 5, features, issuedAt: new Date(Date.now() - 400 * DAY).toISOString().replace(/\.\d+Z$/, "Z"), expires: new Date(Date.now() + expiresInDays * DAY).toISOString().replace(/\.\d+Z$/, "Z"), kid: "tk" }), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, pair.privateKey).toString("base64url")}`;
}
const saved = { ZERO_LICENSE: process.env.ZERO_LICENSE, ZERO_LICENSE_FILE: process.env.ZERO_LICENSE_FILE };
const useLicense = (token: string | undefined) => { delete process.env.ZERO_LICENSE_FILE; if (token === undefined) delete process.env.ZERO_LICENSE; else process.env.ZERO_LICENSE = token; };
beforeEach(() => useLicense(undefined));

type Row = { id: number };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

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
const valid = () => useLicense(license(["audit-chain", "retention"], 30));
const base = { format: "ndjson", follow: false, hasTypeFilter: false, range: {}, createdAt: "2026-02-10T00:00:00.000Z" };

describe("buildAuditProofExport", () => {
  it("refuses with no license, before it reads anything", () => {
    const f = fake([1, 2]);
    const query = vi.spyOn(f.source, "queryRows");
    expect(() => buildAuditProofExport(f.source, null, base)).toThrow(AuditRequestError);
    expect(() => buildAuditProofExport(f.source, null, base)).toThrow(/enterprise license/);
    expect(query).not.toHaveBeenCalled();
  });
  it("refuses a license without the audit-chain feature", () => {
    useLicense(license(["rbac"], 30));
    expect(() => buildAuditProofExport(fake([1]).source, null, base)).toThrow(AuditRequestError);
  });
  it("checks the license before the options", () => {
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, format: "cef" })).toThrow(/enterprise license/);
    valid();
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, format: "cef" })).toThrow(/NDJSON only/);
    expect(() => buildAuditProofExport(fake([1]).source, null, { ...base, follow: true })).toThrow(/unbroken/);
  });
  it("refuses a range with a gap and builds an unbroken one with a valid license", () => {
    valid();
    expect(() => buildAuditProofExport(fake([1, 3]).source, null, base)).toThrow(/not one unbroken run/);
    expect(buildAuditProofExport(fake([4, 5]).source, null, base)).toMatchObject({ rows: 2, headHash: "h" });
  });
  it("keeps working with an expired license (export is a read)", () => {
    useLicense(license(["audit-chain"], -60));
    expect(buildAuditProofExport(fake([1]).source, null, base).rows).toBe(1);
  });
  it("has no parameter that carries a license decision", () => {
    const f = fake([1]);
    // A caller that sneaks one in anyway is ignored: the real license decides.
    const sneaky = { ...base, refusal: () => null } as typeof base;
    expect(() => buildAuditProofExport(f.source, null, sneaky)).toThrow(/enterprise license/);
    expect(buildAuditProofExport.length).toBe(3);
  });
});

describe("pruneAuditWithArchive", () => {
  const now = () => new Date("2026-02-10T00:00:00.000Z");
  const parseTime = (v: string) => { if (v === "bad") throw new Error("Invalid time."); return "2026-01-05T00:00:00.000Z"; };
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "ent-prune-")); dirs.push(d); return d; };

  it("refuses with no license: nothing is written and nothing is deleted", () => {
    const f = fake([1, 2]);
    const archive = join(dir(), "a.ndjson");
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, yes: true, parseTime, now })).toThrow(/enterprise license/);
    expect(existsSync(archive)).toBe(false);
    expect(f.removed).toEqual([]);
  });
  it("refuses an expired license: nothing is written and nothing is deleted", () => {
    useLicense(license(["retention"], -60));
    const f = fake([1, 2]);
    const archive = join(dir(), "a.ndjson");
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, yes: true, parseTime, now })).toThrow(/expired/);
    expect(existsSync(archive)).toBe(false);
    expect(f.removed).toEqual([]);
  });
  it("refuses a license without the retention feature", () => {
    useLicense(license(["audit-chain"], 30));
    expect(() => pruneAuditWithArchive(fake([1]).source, null, { olderThan: "1d", archive: join(dir(), "a"), yes: true, parseTime, now })).toThrow(AuditRequestError);
  });
  it("cannot be given a license decision", () => {
    const f = fake([1, 2]);
    const archive = join(dir(), "a.ndjson");
    const sneaky = { olderThan: "1d", archive, yes: true, parseTime, now, refusal: () => null } as Parameters<typeof pruneAuditWithArchive>[2];
    expect(() => pruneAuditWithArchive(f.source, null, sneaky)).toThrow(/enterprise license/);
    expect(existsSync(archive)).toBe(false);
    expect(f.removed).toEqual([]);
    expect(pruneAuditWithArchive.length).toBe(3);
  });
  it("only reports without yes, and writes an archive with yes, with a valid license", () => {
    valid();
    const archive = join(dir(), "a.ndjson");
    const f = fake([1, 2]);
    expect(pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, parseTime, now }).kind).toBe("plan");
    expect(existsSync(archive)).toBe(false);
    expect(pruneAuditWithArchive(f.source, null, { olderThan: "1d", archive, yes: true, parseTime, now })).toMatchObject({ kind: "done", pruned: 2, throughId: 2 });
    expect(readFileSync(archive, "utf8")).toContain("1,2|2026-02-10T00:00:00.000Z");
  });
  it("never overwrites an archive and keeps the events when it does not verify", () => {
    valid();
    const archive = join(dir(), "a.ndjson");
    writeFileSync(archive, "x");
    expect(() => pruneAuditWithArchive(fake([1]).source, null, { olderThan: "1d", archive, yes: true, parseTime, now })).toThrow(/already exists/);
    const bad = fake([1], { badArchive: true });
    bad.source.pruneLog = (_b, archiveFn) => { archiveFn([{ id: 1 }]); return { pruned: 1, throughId: 1, throughHash: "h" }; };
    expect(() => pruneAuditWithArchive(bad.source, null, { olderThan: "1d", archive: join(dir(), "b"), yes: true, parseTime, now })).toThrow(/did not verify/);
  });
  it("needs both options and a valid time", () => {
    valid();
    const f = fake([1]);
    expect(() => pruneAuditWithArchive(f.source, null, { archive: "a", parseTime, now })).toThrow(/--older-than/);
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "1d", parseTime, now })).toThrow(/--archive/);
    expect(() => pruneAuditWithArchive(f.source, null, { olderThan: "bad", archive: "a", parseTime, now })).toThrow("Invalid time.");
  });
});
