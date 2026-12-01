// Pins the bytes of an export with proof and of a retention archive. The goldens were captured before the paid
// logic moved into the source-available enterprise folder; they must never change without a chain format change.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyTestLicense } from "../../web/__fixtures__/test-license.js";
import { closeAuditLog, recordAudit } from "@0/engine/storage";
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
const fixtures = join(import.meta.dirname, "__fixtures__");
const now = () => new Date("2026-02-10T00:00:00.000Z");
const sinks = () => ({ out: () => {}, err: () => {}, setExitCode: () => {} });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "zero-audit-golden-")); dirs.push(dir);
  const dbPath = join(dir, "audit.db");
  for (let i = 1; i <= 8; i++) recordAudit({ actor: "cli", action: `a.${i}`, subject: `s${i}`, ts: `2026-01-${String(i).padStart(2, "0")}T10:00:00.000Z`, detail: { n: i } }, { dbPath });
  return { dir, dbPath };
}
function check(name: string, actual: string) {
  const file = join(fixtures, name);
  if (process.env.UPDATE_AUDIT_GOLDEN && !existsSync(file)) writeFileSync(file, actual);
  expect(actual).toBe(readFileSync(file, "utf8"));
}

describe("audit chain files are byte-stable", () => {
  it("export with proof matches the golden", async () => {
    const { dir, dbPath } = setup();
    const file = join(dir, "proof.ndjson");
    await runAuditExport({ withProof: true, output: file }, { dbPath, ...sinks(), ...lic(full), now });
    check("audit-proof.golden.ndjson", readFileSync(file, "utf8"));
  });

  it("a range export with proof matches the golden", async () => {
    const { dir, dbPath } = setup();
    const file = join(dir, "proof.ndjson");
    await runAuditExport({ withProof: true, output: file, since: "2026-01-03T00:00:00.000Z", until: "2026-01-06T00:00:00.000Z" }, { dbPath, ...sinks(), ...lic(full), now });
    check("audit-proof-range.golden.ndjson", readFileSync(file, "utf8"));
  });

  it("the retention archive matches the golden and the free verifier accepts it", () => {
    const { dir, dbPath } = setup();
    const archive = join(dir, "archive.ndjson");
    runAuditPrune({ olderThan: "2026-01-05T00:00:00.000Z", archive, yes: true }, { dbPath, ...sinks(), ...lic(full), now });
    check("audit-archive.golden.ndjson", readFileSync(archive, "utf8"));
    let code = -1;
    runAuditVerify({ file: archive }, { dbPath, out: () => {}, err: () => {}, setExitCode: v => { code = v; } });
    expect(code).toBe(0);
  });
});
