// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Trial issuing: issue-license.mjs --trial and its ledger. Keys are generated in memory and written to
// a temp directory that is removed afterwards; nothing here is a real key.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { FEATURE_REGISTRY, formatLicenseStatus, licenseStatus, verifyLicense, type LicensePayloadV2 } from "./index.js";
import { TRIAL_LIMITS, trialEntitlements } from "../tools/trial-lib.mjs";

const pair = generateKeyPairSync("ed25519");
const KEYS = { t1: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const ISSUED = "2027-01-15T12:00:00Z";
const NOW = new Date(ISSUED);
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const tool = fileURLToPath(new URL("../tools/issue-license.mjs", import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "0ent-trial-"));
  dirs.push(dir);
  const keyFile = join(dir, "k.pem");
  writeFileSync(keyFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  const ledger = join(dir, "trial-ledger.jsonl");
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [tool, "--key", keyFile, "--kid", "t1", ...(args.includes("--trial") && !args.includes("--tenant") && !args.includes("--no-tenant") ? ["--tenant", "org_example"] : []), ...args.filter((a) => a !== "--no-tenant")], { encoding: "utf8", timeout: 15_000, env: { ...process.env, ZERO_TRIAL_LEDGER: "", ...env } });
  const lines = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, keyFile, ledger, run, lines };
}

const trialArgs = (org: string, extra: string[] = []) => ["--trial", "--org", org, "--tenant", "org_example", "--issued", ISSUED, ...extra];
const payloadOf = (stdout: string) => verifyLicense(stdout.trim(), NOW, KEYS).payload as LicensePayloadV2;

describe("issue-license --trial", { timeout: 30_000 }, () => {
  it("binds every trial to an organisation or hub tenant and refuses one without --tenant", () => {
    const t = setup();
    const missing = t.run(["--trial", "--no-tenant", "--org", "Example Org", "--issued", ISSUED]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("--tenant is required");
    expect(t.lines()).toEqual([]);
    const r = t.run(trialArgs("Example Org"));
    expect(r.status, r.stderr).toBe(0);
    expect(verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub", tenant: "org_example" })).toMatchObject({ ok: true, binding: "bound" });
    expect(verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub", tenant: "org_other" })).toMatchObject({ ok: false, reason: "tenant-mismatch" });
    expect(r.stderr).toContain("tenant:   org_example");
    expect(t.lines()).toEqual([expect.objectContaining({ kind: "trial", tenant: "org_example" })]);
  });

  it("issues a 30 day all-feature trial that the verifier accepts and shows as a trial", () => {
    const t = setup();
    const r = t.run(trialArgs("Example Org"));
    expect(r.status, r.stderr).toBe(0);
    const v = verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub" });
    expect(v).toMatchObject({ ok: true, state: "valid", features: FEATURE_REGISTRY.map((f) => f.name), unknownFeatures: [], expires: iso(NOW.getTime() + 30 * DAY) });
    expect(v.payload).toMatchObject({ v: 2, trial: true, org: "Example Org", plan: "trial", seats: 10, aud: ["cli", "hub", "brain", "runner"] });
    expect((v.payload as LicensePayloadV2).trialExtension).toBeUndefined();
    expect(v.entitlements.ha).toEqual({ nodes: TRIAL_LIMITS.nodes });
    expect(v.entitlements.saml).toEqual({});
    const status = licenseStatus({ ZERO_LICENSE: r.stdout.trim() }, NOW, KEYS);
    expect(status.trial).toBe(true);
    expect(formatLicenseStatus(status).join("\n")).toContain("trial, 30 days left");
    expect(t.lines()).toEqual([expect.objectContaining({ kind: "trial", org: "Example Org", id: v.payload!.id })]);
  });

  it("prints a summary with the ledger path and never the key", () => {
    const t = setup();
    const r = t.run(trialArgs("Example Org"));
    expect(r.stderr).toContain("Example Org");
    expect(r.stderr).toContain("expires:  2027-02-14T12:00:00Z");
    expect(r.stderr).toContain(`ledger:   ${t.ledger}`);
    expect(r.stderr).not.toContain("PRIVATE KEY");
    expect(r.stdout).not.toContain("PRIVATE KEY");
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
  });

  it("carries explicit limits for every limit key in the registry and mentions no price", () => {
    const keys = new Set(FEATURE_REGISTRY.flatMap((f) => f.limits));
    for (const k of keys) expect(TRIAL_LIMITS, k).toHaveProperty(k);
    expect(Object.keys(trialEntitlements())).toEqual(FEATURE_REGISTRY.map((f) => f.name));
    const t = setup();
    const r = t.run(trialArgs("Example Org", ["--seats", "4"]));
    expect(payloadOf(r.stdout).seats).toBe(4);
    expect(r.stdout + r.stderr + readFileSync(t.ledger, "utf8")).not.toMatch(/price|eur|usd|\$/i);
  });

  it("works without an org, which cannot be rate limited", () => {
    const t = setup();
    expect(t.run(["--trial", "--issued", ISSUED]).status).toBe(0);
    expect(t.run(["--trial", "--issued", ISSUED]).status).toBe(0);
    expect(t.lines().every((l) => l.org === null)).toBe(true);
  });

  it("refuses a second trial for the same org, however it is spelled", () => {
    const t = setup();
    expect(t.run(trialArgs("Example Org")).status).toBe(0);
    const r = t.run(trialArgs("  example   ORG "));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("One trial per organisation");
    expect(r.stdout).toBe("");
    expect(t.lines()).toHaveLength(1);
    expect(t.run(trialArgs("Other Org")).status).toBe(0);
  });

  it("extends once by 30 days and records the extension in the payload and ledger", () => {
    const t = setup();
    const first = t.run(trialArgs("Example Org"));
    const later = iso(NOW.getTime() + 20 * DAY);
    const r = t.run(["--trial", "--extend", "--org", "Example Org", "--reason", "security review slipped", "--issued", later]);
    expect(r.status, r.stderr).toBe(0);
    const at = new Date(later);
    const v = verifyLicense(r.stdout.trim(), at, KEYS);
    expect(v).toMatchObject({ ok: true, state: "valid", expires: iso(NOW.getTime() + 60 * DAY) });
    expect(v.payload).toMatchObject({ trial: true, org: "Example Org", trialExtension: { reason: "security review slipped", at: later } });
    expect(v.payload!.id).not.toBe(payloadOf(first.stdout).id);
    const status = licenseStatus({ ZERO_LICENSE: r.stdout.trim() }, at, KEYS);
    expect(status.trialExtended).toBe(true);
    expect(t.lines()[1]).toMatchObject({ kind: "extension", reason: "security review slipped" });
  });

  it("refuses a second extension, and an extension without a reason, org or trial", () => {
    const t = setup();
    expect(t.run(trialArgs("Example Org")).status).toBe(0);
    const ext = ["--trial", "--extend", "--org", "Example Org", "--issued", ISSUED];
    expect(t.run([...ext, "--reason", "first"]).status).toBe(0);
    const again = t.run([...ext, "--reason", "second"]);
    expect(again.status).toBe(2);
    expect(again.stderr).toContain("already had its one extension");
    expect(again.stderr).toContain("first");
    expect(t.run(ext).stderr).toContain("--extend needs --reason");
    expect(t.run(["--trial", "--extend", "--reason", "x"]).stderr).toContain("--org");
    expect(t.run(["--trial", "--extend", "--org", "Nobody", "--reason", "x"]).stderr).toContain("no trial for");
    expect(t.lines()).toHaveLength(2);
  });

  it("allows a second trial and a second extension only with --force and a reason, written to the ledger", () => {
    const t = setup();
    t.run(trialArgs("Example Org"));
    const noReason = t.run(trialArgs("Example Org", ["--force"]));
    expect(noReason.status).toBe(2);
    expect(noReason.stderr).toContain("--force needs --reason");
    const forced = t.run(trialArgs("Example Org", ["--force", "--reason", "partner pilot restarted"]));
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stderr).toContain("forced:   partner pilot restarted");
    t.run(["--trial", "--extend", "--org", "Example Org", "--reason", "one", "--issued", ISSUED]);
    const second = t.run(["--trial", "--extend", "--org", "Example Org", "--force", "--reason", "board asked", "--issued", ISSUED]);
    expect(second.status, second.stderr).toBe(0);
    const [, f, , s] = t.lines();
    expect(f).toMatchObject({ kind: "trial", forced: true, forceReason: "partner pilot restarted" });
    expect(s).toMatchObject({ kind: "extension", forced: true, forceReason: "board asked", reason: "board asked" });
  });

  it("refuses a key or ledger path inside the repository", () => {
    const t = setup();
    const inRepo = fileURLToPath(new URL("../tools/trial-ledger.jsonl", import.meta.url));
    const r = t.run(trialArgs("Example Org", ["--ledger", inRepo]));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("outside the repository");
    expect(existsSync(inRepo)).toBe(false);
    const viaEnv = t.run(trialArgs("Example Org"), { ZERO_TRIAL_LEDGER: inRepo });
    expect(viaEnv.status).toBe(2);
    const keyInRepo = fileURLToPath(new URL("../tools/k.pem", import.meta.url));
    writeFileSync(keyInRepo, readFileSync(t.keyFile));
    try {
      const k = spawnSync(process.execPath, [tool, "--key", keyInRepo, "--kid", "t1", ...trialArgs("Example Org", ["--ledger", t.ledger])], { encoding: "utf8", timeout: 15_000 });
      expect(k.status).toBe(2);
      expect(k.stderr).toContain("outside the repository");
      expect(k.stdout).toBe("");
      expect(t.lines()).toHaveLength(0);
    } finally {
      rmSync(keyInRepo, { force: true });
    }
  });

  it("honours --ledger and ZERO_TRIAL_LEDGER outside the repository", () => {
    const t = setup();
    const custom = join(t.dir, "custom.jsonl");
    expect(t.run(trialArgs("Example Org", ["--ledger", custom])).status).toBe(0);
    expect(existsSync(custom)).toBe(true);
    expect(existsSync(t.ledger)).toBe(false);
    const viaEnv = join(t.dir, "env.jsonl");
    expect(t.run(trialArgs("Example Org"), { ZERO_TRIAL_LEDGER: viaEnv }).status).toBe(0);
    expect(existsSync(viaEnv)).toBe(true);
  });

  it("stops on a corrupt ledger without issuing or changing it", () => {
    const t = setup();
    t.run(trialArgs("Example Org"));
    appendFileSync(t.ledger, "{not json\n");
    const before = readFileSync(t.ledger, "utf8");
    const r = t.run(trialArgs("Other Org"));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("corrupt at line 2");
    expect(r.stdout).toBe("");
    expect(readFileSync(t.ledger, "utf8")).toBe(before);
    writeFileSync(t.ledger, `${JSON.stringify({ kind: "trial", id: "x" })}\n`);
    expect(t.run(trialArgs("Other Org")).stderr).toContain("corrupt at line 1");
  });

  it("rejects trial-only flags without --trial and flags that conflict with it", () => {
    const t = setup();
    expect(t.run(["--org", "X", "--customer", "C", "--seats", "1", "--features", "rbac", "--expires", "2027-12-01T00:00:00Z"]).stderr).toContain("only goes with --trial");
    expect(t.run(["--trial", "--features", "rbac"]).stderr).toContain("cannot be combined");
    expect(t.run(["--trial", "--org", "X", "--reason", "why"]).stderr).toContain("--reason only goes with");
    expect(t.lines()).toHaveLength(0);
  });

  it("stays compatible with verifiers that ignore trial fields and unknown fields", () => {
    const t = setup();
    const p = payloadOf(t.run(trialArgs("Example Org")).stdout);
    const { trial: _t, org: _o, ...plain } = p;
    const resign = (obj: unknown) => {
      const bytes = Buffer.from(JSON.stringify(obj));
      return `${bytes.toString("base64url")}.${sign(null, bytes, pair.privateKey as KeyObject).toString("base64url")}`;
    };
    const stripped = verifyLicense(resign(plain), NOW, KEYS);
    expect(stripped).toMatchObject({ ok: true, state: "valid", features: FEATURE_REGISTRY.map((f) => f.name) });
    expect(licenseStatus({ ZERO_LICENSE: resign(plain) }, NOW, KEYS).trial).toBe(false);
    expect(verifyLicense(resign({ ...p, futureField: { a: 1 }, entitlements: { ...p.entitlements, "future-thing": { x: 1 } } }), NOW, KEYS)).toMatchObject({ ok: true, unknownFeatures: ["future-thing"] });
  });
});
