import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyTestLicense } from "../../web/__fixtures__/test-license.js";
import { closeAuditLog, recordAudit, verifyAuditLog } from "@0/engine/storage";
import { runAuditExport, runAuditPrune, runAuditVerify } from "../audit-log.js";


// Real signed test licenses, applied to the process the way the product reads them. "readOnly" is expired past the grace period.
type Mode = "full" | "readOnly" | "none";
const restores: Array<() => void> = [];
const full: Mode = "full"; const readOnly: Mode = "readOnly"; const none: Mode = "none";
function lic(mode: Mode): Record<string, never> {
  while (restores.length) restores.pop()!();
  const features = ["audit-chain", "retention"];
  if (mode === "full") restores.push(applyTestLicense(features));
  else if (mode === "readOnly") restores.push(applyTestLicense(features, { issuedAt: new Date(Date.now() - 400 * 86_400_000).toISOString(), expires: new Date(Date.now() - 60 * 86_400_000).toISOString() }));
  else { const saved = { a: process.env.ZERO_LICENSE, b: process.env.ZERO_LICENSE_FILE }; delete process.env.ZERO_LICENSE; delete process.env.ZERO_LICENSE_FILE; restores.push(() => { if (saved.a !== undefined) process.env.ZERO_LICENSE = saved.a; if (saved.b !== undefined) process.env.ZERO_LICENSE_FILE = saved.b; }); }
  return {};
}
const dirs: string[] = [];
afterEach(() => { while (restores.length) restores.pop()!(); closeAuditLog(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T10:00:00.000Z`;
function setup(count = 8) {
  const dir = mkdtempSync(join(tmpdir(), "zero-audit-ret-")); dirs.push(dir);
  const dbPath = join(dir, "audit.db");
  for (let i = 1; i <= count; i++) recordAudit({ actor: "cli", action: `a.${i}`, ts: day(i) }, { dbPath });
  return { dir, dbPath };
}

const io = () => { const out: string[] = []; const err: string[] = []; let code = -1; return { out, err, get code() { return code; }, deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), setExitCode: (v: number) => { code = v; } } }; };
const now = () => new Date("2026-02-10T00:00:00.000Z");

describe("0 config audit-export --with-proof", () => {
  it("writes a chain file that audit-verify --file accepts", async () => {
    const { dir, dbPath } = setup();
    const file = join(dir, "proof.ndjson");
    const a = io();
    await runAuditExport({ withProof: true, output: file }, { dbPath, ...a.deps, ...lic(full), now });
    expect(a.code).toBe(0);
    expect(a.err.join(" ")).toMatch(/Wrote 8 chained events with proof/);
    const b = io();
    runAuditVerify({ file }, { dbPath, ...b.deps });
    expect(b.code).toBe(0);
    expect(b.out[0]).toBe("Chain file intact: 8 chained events, ids 1 to 8.");
  });

  it("is refused without a license, and still works with an expired one", async () => {
    const { dbPath } = setup(3);
    const a = io();
    await runAuditExport({ withProof: true }, { dbPath, ...a.deps, ...lic(none), now });
    expect(a.code).toBe(2);
    expect(a.err.join(" ")).toContain("needs an enterprise license");
    const b = io();
    await runAuditExport({ withProof: true }, { dbPath, ...b.deps, ...lic(readOnly), now });
    expect(b.code).toBe(0);
    expect(b.out.join("\n").split("\n")).toHaveLength(4); // 3 rows and the trailer
  });

  it("refuses formats and filters that cannot carry a proof", async () => {
    const { dbPath } = setup(3);
    for (const options of [{ format: "cef" }, { type: ["a"] }, { follow: true }]) {
      const a = io();
      await runAuditExport({ withProof: true, ...options }, { dbPath, ...a.deps, ...lic(full), now });
      expect(a.code).toBe(2);
    }
  });

  it("the plain export needs the audit-export entitlement, which an audit-chain key does not carry", async () => {
    const { dbPath } = setup(3);
    const a = io();
    await runAuditExport({}, { dbPath, ...a.deps, ...lic(none), now });
    expect(a.code).toBe(2);
    expect(a.err.join("\n")).toMatch(/Audit log export needs an enterprise license/);
    const b = io();
    await runAuditExport({}, { dbPath, ...b.deps, ...lic(full), now });
    expect(b.code).toBe(2);
    expect(b.err.join("\n")).toMatch(/does not include audit log export/);
  });
});

describe("0 config audit-verify --file", () => {
  it("names the first break of a tampered file and exits 1", async () => {
    const { dir, dbPath } = setup(4);
    const file = join(dir, "proof.ndjson");
    await runAuditExport({ withProof: true, output: file }, { dbPath, ...io().deps, ...lic(full), now });
    writeFileSync(file, readFileSync(file, "utf8").replace('"actor":"cli"', '"actor":"mallory"'));
    const a = io();
    runAuditVerify({ file }, { dbPath, ...a.deps });
    expect(a.code).toBe(1);
    expect(a.out[0]).toBe("Chain file BROKEN at event 1: row content does not match its hash.");
  });

  it("exits 2 for a file that cannot be read", () => {
    const { dbPath } = setup(1);
    const a = io();
    runAuditVerify({ file: "/nonexistent/x.ndjson" }, { dbPath, ...a.deps });
    expect(a.code).toBe(2);
  });
});

describe("0 config audit-prune", () => {
  it("reports without --yes and changes nothing", () => {
    const { dir, dbPath } = setup();
    const a = io();
    runAuditPrune({ olderThan: "2026-01-05", archive: join(dir, "a.ndjson") }, { dbPath, ...a.deps, ...lic(full), now });
    expect(a.code).toBe(0);
    expect(a.out[0]).toMatch(/^Would write 4 events \(ids 1 to 4\)/);
    expect(existsSync(join(dir, "a.ndjson"))).toBe(false);
    expect(verifyAuditLog({ dbPath }).rows).toBe(8);
  });

  it("archives, removes, and leaves a log and an archive that both verify", () => {
    const { dir, dbPath } = setup();
    const archive = join(dir, "a.ndjson");
    const a = io();
    runAuditPrune({ olderThan: "2026-01-05", archive, yes: true }, { dbPath, ...a.deps, ...lic(full), now });
    expect(a.code).toBe(0);
    expect(a.out[0]).toBe(`Archived 4 events to ${archive} and removed them from the log.`);
    expect(verifyAuditLog({ dbPath })).toMatchObject({ ok: true, rows: 4, checkpoints: 1 });
    const b = io();
    runAuditVerify({ file: archive }, { dbPath, ...b.deps });
    expect(b.code).toBe(0);
    expect(b.out.join("\n")).toContain("the live log continues from this file");
  });

  it("never overwrites an archive and removes nothing in that case", () => {
    const { dir, dbPath } = setup();
    const archive = join(dir, "a.ndjson");
    writeFileSync(archive, "precious");
    const a = io();
    runAuditPrune({ olderThan: "2026-01-05", archive, yes: true }, { dbPath, ...a.deps, ...lic(full), now });
    expect(a.code).toBe(2);
    expect(readFileSync(archive, "utf8")).toBe("precious");
    expect(verifyAuditLog({ dbPath }).rows).toBe(8);
  });

  it("is refused after the license expired (read-only) and without a license; the log is untouched", () => {
    const { dir, dbPath } = setup();
    for (const license of [readOnly, none]) {
      const a = io();
      runAuditPrune({ olderThan: "2026-01-05", archive: join(dir, "a.ndjson"), yes: true }, { dbPath, ...a.deps, ...lic(license), now });
      expect(a.code).toBe(2);
    }
    expect(verifyAuditLog({ dbPath }).rows).toBe(8);
  });

  it("requires --older-than and --archive", () => {
    const { dbPath } = setup(2);
    const a = io();
    runAuditPrune({ archive: "x" }, { dbPath, ...a.deps, ...lic(full), now });
    expect(a.code).toBe(2);
    const b = io();
    runAuditPrune({ olderThan: "1d" }, { dbPath, ...b.deps, ...lic(full), now });
    expect(b.code).toBe(2);
  });
});

describe("audit chain after retention", () => {
  const prune = (dbPath: string, archive: string) => { const a = io(); runAuditPrune({ olderThan: "2026-01-05", archive, yes: true }, { dbPath, ...a.deps, ...lic(full), now }); expect(a.code).toBe(0); };

  it("detects an edit to a surviving event after a prune", () => {
    const { dir, dbPath } = setup();
    prune(dbPath, join(dir, "a.ndjson"));
    closeAuditLog();
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TRIGGER audit_events_no_update");
    db.prepare("UPDATE audit_events SET subject = 'forged' WHERE id = 6").run();
    db.close();
    const a = io();
    runAuditVerify({}, { dbPath, ...a.deps });
    expect(a.code).toBe(1);
    expect(a.out[0]).toMatch(/BROKEN at event 6/);
  });

  it("detects a forged rotation checkpoint and an edited archive", () => {
    const { dir, dbPath } = setup();
    const archive = join(dir, "a.ndjson");
    prune(dbPath, archive);
    writeFileSync(archive, readFileSync(archive, "utf8").replace('"a.2"', '"a.9"'));
    const b = io();
    runAuditVerify({ file: archive }, { dbPath, ...b.deps });
    expect(b.code).toBe(1);
    closeAuditLog();
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TRIGGER audit_checkpoints_no_update");
    db.prepare("UPDATE audit_checkpoints SET through_hash = ?").run("ab".repeat(32));
    db.close();
    const c = io();
    runAuditVerify({}, { dbPath, ...c.deps });
    expect(c.code).toBe(1);
  });

  it("an expired license refuses prune but never blocks verify or the proof export", async () => {
    const { dir, dbPath } = setup();
    const a = io();
    runAuditPrune({ olderThan: "2026-01-05", archive: join(dir, "a.ndjson"), yes: true }, { dbPath, ...a.deps, ...lic(readOnly), now });
    expect(a.code).toBe(2);
    const v = io();
    runAuditVerify({}, { dbPath, ...v.deps });
    expect(v.code).toBe(0);
    const file = join(dir, "p.ndjson");
    const e = io();
    await runAuditExport({ withProof: true, output: file }, { dbPath, ...e.deps, ...lic(readOnly), now });
    expect(e.code).toBe(0);
    const f = io();
    runAuditVerify({ file }, { dbPath, ...f.deps });
    expect(f.code).toBe(0);
  });

  it("a log written before the chain existed still verifies, and can be exported and pruned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zero-audit-old-")); dirs.push(dir);
    const dbPath = join(dir, "audit.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL, outcome TEXT NOT NULL, detail_json TEXT NOT NULL)");
    db.prepare("INSERT INTO audit_events (ts, actor, action, subject, outcome, detail_json) VALUES ('2025-12-01T00:00:00.000Z','old','legacy','','ok','{}')").run();
    db.close();
    for (let i = 1; i <= 4; i++) recordAudit({ actor: "cli", action: `a.${i}`, ts: day(i) }, { dbPath });
    const v = io();
    runAuditVerify({}, { dbPath, ...v.deps });
    expect(v.code).toBe(0);
    expect(v.out.join("\n")).toMatch(/written before the chain existed/);
    const file = join(dir, "p.ndjson");
    const e = io();
    await runAuditExport({ withProof: true, output: file, since: "2026-01-01" }, { dbPath, ...e.deps, ...lic(full), now });
    expect(e.code).toBe(0);
    const f = io();
    runAuditVerify({ file }, { dbPath, ...f.deps });
    expect(f.code).toBe(0);
  });
});
