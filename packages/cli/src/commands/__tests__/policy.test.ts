import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAuditLog, listAudit } from "@0/engine/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCentralPolicyToFix, applyCentralPolicyToScan } from "../../central-policy/apply.js";
import { CENTRAL_BUNDLE_FORMAT, centralSignedBytes } from "../../central-policy/bundle.js";
import { runPolicyFetch, runPolicyStatus } from "../policy.js";

let licenseRefusal: string | null = null;
vi.mock("../../enterprise-bridge.js", async importOriginal => ({ ...(await importOriginal<typeof import("../../enterprise-bridge.js")>()), policyDistributionRefusal: () => licenseRefusal }));

const pair = generateKeyPairSync("ed25519");
const pem = (k: KeyObject) => k.export({ format: "pem", type: "spki" }).toString();
const NOW = new Date("2026-06-01T12:00:00Z");
const iso = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString().replace(".000Z", "Z");
function bundle(doc: unknown, version = 1): string {
  const bytes = Buffer.from(JSON.stringify(doc));
  const issuedAt = iso(-1), expiresAt = iso(5);
  return JSON.stringify({ format: CENTRAL_BUNDLE_FORMAT, version, issuedAt, expiresAt, policy: bytes.toString("base64"), signature: sign(null, centralSignedBytes(version, issuedAt, expiresAt, bytes), pair.privateKey).toString("base64") });
}

describe("0security policy", () => {
  let home: string, db: string, file: string;
  let out: string[], err: string[];
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "pc-")); db = join(home, "audit.db"); file = join(home, "policy.json"); out = []; err = []; licenseRefusal = null; process.exitCode = 0; });
  afterEach(() => { closeAuditLog(); rmSync(home, { recursive: true, force: true }); process.exitCode = 0; });
  const env = (extra: Record<string, string> = {}) => ({ ZERO_POLICY_FILE: file, ZERO_POLICY_KEY: pem(pair.publicKey), ZERO_POLICY_REPOSITORY: "acme/api", ...extra });
  const deps = (e: NodeJS.ProcessEnv) => ({ out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: e, home, now: () => NOW });
  const apply = { err: (t: string) => err.push(t), get home() { return home; }, now: () => NOW, license: () => licenseRefusal };

  it("status --json reports an unconfigured runner as not bound", () => {
    runPolicyStatus({ json: true }, deps({}));
    expect(JSON.parse(out[0]!)).toMatchObject({ configured: false, signature: "none" });
    expect(process.exitCode).toBe(0);
  });

  it("status shows source, version and signature state for a configured file", () => {
    writeFileSync(file, bundle({ schemaVersion: 1 }, 4));
    runPolicyStatus({}, deps(env()));
    expect(out.join("\n")).toMatch(/Version: 4 {3}Signature: valid/);
    expect(process.exitCode).toBe(0);
  });

  it("status exits 1 and says why when the policy does not verify or the license is missing", () => {
    writeFileSync(file, bundle({ schemaVersion: 1 }));
    runPolicyStatus({ json: true }, deps(env({ ZERO_POLICY_KEY: pem(generateKeyPairSync("ed25519").publicKey) })));
    expect(JSON.parse(out[0]!)).toMatchObject({ signature: "invalid" });
    expect(process.exitCode).toBe(1);
    out.length = 0;
    licenseRefusal = "Policy distribution needs an enterprise license.";
    runPolicyStatus({}, deps(env()));
    expect(out.join("\n")).toMatch(/Problem: Policy distribution needs an enterprise license/);
    expect(process.exitCode).toBe(1);
  });

  it("fetch refuses without the entitlement and with no configuration", async () => {
    licenseRefusal = "Policy distribution needs an enterprise license.";
    await runPolicyFetch({}, deps(env()));
    expect(err.join("\n")).toMatch(/needs an enterprise license/);
    expect(process.exitCode).toBe(2);
    err.length = 0; licenseRefusal = null;
    await runPolicyFetch({}, deps({}));
    expect(err.join("\n")).toMatch(/ZERO_POLICY_URL/);
  });

  it("fetch pulls the policy through the HTTP contract and caches it", async () => {
    const get = vi.fn(async () => ({ status: 200, etag: '"a"', text: bundle({ schemaVersion: 1 }, 2) }));
    await runPolicyFetch({}, { ...deps({ ZERO_POLICY_URL: "https://policy.example.com/p", ZERO_POLICY_KEY: pem(pair.publicKey), ZERO_POLICY_TOKEN: "t" }), get });
    expect(out.join("\n")).toMatch(/Fetched policy version 2/);
    expect(out.join("\n")).toMatch(/Signature: valid/);
  });

  describe("wired into scan and fix", () => {
    const scanOptions = (o: Record<string, unknown> = {}) => ({ budget: "50", timeout: "3600", skill: "scan", format: "md", passes: "1", explicit: ["budget"], model: "claude-sonnet-4-6", dbPath: db, ...o }) as Parameters<typeof applyCentralPolicyToScan>[1];
    const events = () => listAudit({}, { dbPath: db }).events.map(e => e.action);

    it("scan: caps the budget before anything starts, and a tier map cannot raise it again", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { budgets: { maxScanUsd: 5 } } }));
      const applied = await applyCentralPolicyToScan(".", scanOptions(), apply, env());
      expect(applied.budget).toBe("5");
      expect(applied.centralGuard).toBeTypeOf("function");
      const afterTier = applied.centralGuard!({ ...applied, budget: "20" });
      expect(afterTier.budget).toBe("5");
      expect(events()).toContain("policy.applied");
      expect(events().filter(e => e === "policy.override_refused")).toHaveLength(1);
    });

    it("scan: checks the resolved Pi model and provider against the signed policy", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: {
        models: { allowed: ["gpt-6-luna"], default: "gpt-6-luna" }, keySources: { providers: ["openai"] },
      } }));
      const applied = await applyCentralPolicyToScan(".", scanOptions({ provider: "openai" }), apply, env());
      expect(applied.model).toBe("gpt-6-luna");
      const admit = applied.centralPiAdmission!;
      expect(admit(applied, "openai", "gpt-6-luna")).toBe(true);
      expect(admit(applied, "openai", "gpt-4o-mini")).toBe(false);
      expect(admit(applied, "azure", "gpt-6-luna")).toBe(false);
    });

    it("scan: retains the signed report settings for an attached Pi review", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: {
        severity: { failOn: "medium" }, suppression: { allowScopeSuppress: false },
      } }));
      const applied = await applyCentralPolicyToScan(".", scanOptions({ failOn: "high", scopeSarif: "suppress" }), apply, env());
      expect(applied).toMatchObject({ failOn: "medium", scopeSarif: "label", centralPolicyDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    });

    it("scan: requires an environment credential for local Pi admission", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { keySources: { storedCredentials: false } } }));
      const applied = await applyCentralPolicyToScan(".", scanOptions({ provider: "openai", model: "gpt-6-luna" }),
        apply, env({ OPENAI_API_KEY: "fixture-key" }));
      expect(applied.centralGuard).toBeTypeOf("function");
      expect(applied.centralEnvironmentCredentialsOnly).toBe(true);
      expect(applied.centralPiAdmission?.(applied, "openai", "gpt-6-luna")).toBe(true);
    });

    it("scan: a tier cannot pick a skill the policy does not allow", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { skills: { allowed: ["scan"] } } }));
      const applied = await applyCentralPolicyToScan(".", scanOptions({ budget: "3" }), apply, env());
      expect(() => applied.centralGuard!({ ...applied, skill: "other-pack/yolo" })).toThrow(/not allowed/);
    });

    it("scan: a kill switch stops the run; no central policy leaves the options untouched", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { agent: { killSwitch: true } } }));
      await expect(applyCentralPolicyToScan(".", scanOptions(), apply, env())).rejects.toThrow(/kill switch/);
      const options = scanOptions();
      expect(await applyCentralPolicyToScan(".", options, apply, {})).toBe(options);
    });

    it("scan: forbids a Nuclei scan of an unlisted host and the executed proof of concept", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { agent: { network: "allowlist", networkHosts: ["*.acme.test"], exploitationAllowed: true } } }));
      await expect(applyCentralPolicyToScan(".", scanOptions({ targetUrl: "https://prod.example.com" }), apply, env())).rejects.toThrow(/not on the central policy's list/);
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { agent: { exploitationAllowed: false } } }, 2));
      await expect(applyCentralPolicyToScan(".", scanOptions({ pocImage: `x@sha256:${"a".repeat(64)}` }), apply, env())).rejects.toThrow(/does not allow/);
    });

    it("scan: the unlicensed message is clear when the endpoint is configured", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1 }));
      licenseRefusal = "Policy distribution needs an enterprise license.";
      await expect(applyCentralPolicyToScan(".", scanOptions(), { ...apply, license: () => licenseRefusal }, env())).rejects.toThrow(/needs an enterprise license[\s\S]*policy-distribution entitlement/);
    });

    it("fix: caps --timeout at budgets.maxTimeoutSeconds", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { budgets: { maxTimeoutSeconds: 60 } } }));
      const options = { budget: "1", timeout: "99999", model: "claude-sonnet-4-6", dbPath: db } as Parameters<typeof applyCentralPolicyToFix>[0];
      const next = await applyCentralPolicyToFix(options, { typedBudget: true, typedTimeout: true, git: async () => "https://github.com/acme/api", err: t => err.push(t) }, env(), { home, now: () => NOW, license: () => null });
      expect(Number(next.timeout)).toBe(60);
      expect(events()).toContain("policy.override_refused");
      const lower = await applyCentralPolicyToFix({ ...options, timeout: "30" }, { typedBudget: true, typedTimeout: true, git: async () => "https://github.com/acme/api", err: () => {} }, env(), { home, now: () => NOW, license: () => null });
      expect(lower.timeout).toBe("30");
    });

    it("fix: applies the budget cap and merges the central fix policy with the local one", async () => {
      writeFileSync(file, bundle({ schemaVersion: 1, defaults: { budgets: { maxFixUsd: 2 }, fixPolicy: { approvedLibraries: ["zod"], rules: ["no new deps"] } } }));
      const options = { budget: "10", model: "claude-sonnet-4-6", variantBudget: "4", dbPath: db } as Parameters<typeof applyCentralPolicyToFix>[0];
      const next = await applyCentralPolicyToFix(options, { typedBudget: true, git: async () => "git@github.com:acme/api.git", err: t => err.push(t) }, env(), { home, now: () => NOW, license: () => null });
      expect(next).toMatchObject({ budget: "2", variantBudget: "2" });
      const merged = next.centralFixPolicy!({ approvedLibraries: ["lodash"], rules: ["small diffs"] });
      expect(merged.approvedLibraries).toEqual(["zod"]);
      expect(merged.rules).toEqual(["no new deps", "small diffs"]);
      expect(events()).toContain("policy.override_refused");
    });
  });
});
