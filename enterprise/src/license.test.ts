// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// All tests are offline. The signing key is generated in memory; no private key is stored anywhere.
import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ENTERPRISE_FEATURES,
  ENTERPRISE_URL,
  FEATURE_REGISTRY,
  LICENSE_AUDIENCES,
  EnterpriseLicenseError,
  GRACE_DAYS,
  PRODUCTION_PUBLIC_KEYS,
  assertFeature,
  featureMode,
  formatLicenseStatus,
  hasFeature,
  licenseStatus,
  loadLicense,
  requireFeature,
  verifyLicense,
  entitlementLimit,
  type LicensePayloadV1,
  type LicensePayloadV2,
} from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-15T12:00:00Z");

const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pub = (k: { publicKey: KeyObject }) => k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const KEYS = { t1: pub(pair) };

function payload(over: Partial<LicensePayloadV1> = {}): LicensePayloadV1 {
  return {
    v: 1,
    id: "lic_test",
    customer: "Test Customer",
    seats: 25,
    features: ["findings-server", "rbac"],
    issuedAt: "2026-12-01T00:00:00Z",
    expires: "2027-12-01T00:00:00Z",
    kid: "t1",
    ...over,
  };
}

function mint(p: unknown, key: KeyObject = pair.privateKey): string {
  const bytes = Buffer.from(JSON.stringify(p), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, key).toString("base64url")}`;
}

const verify = (token: string, now = NOW) => verifyLicense(token, now, KEYS);

describe("verifyLicense", () => {
  it("accepts a genuine token before expiry", () => {
    const v = verify(mint(payload()));
    expect(v).toMatchObject({ ok: true, state: "valid", reason: null, expires: "2027-12-01T00:00:00Z" });
    expect(v.features).toEqual(["findings-server", "rbac"]);
    expect(v.payload?.customer).toBe("Test Customer");
  });

  it("enters grace at the exact expiry instant and ends it after 30 days", () => {
    const token = mint(payload());
    const exp = Date.parse("2027-12-01T00:00:00Z");
    expect(verify(token, new Date(exp - 1)).state).toBe("valid");
    expect(verify(token, new Date(exp)).state).toBe("grace");
    expect(verify(token, new Date(exp)).ok).toBe(true);
    expect(verify(token, new Date(exp + GRACE_DAYS * DAY - 1)).state).toBe("grace");
    const after = verify(token, new Date(exp + GRACE_DAYS * DAY));
    expect(after).toMatchObject({ state: "expired", ok: false });
    expect(after.features).toEqual(["findings-server", "rbac"]);
  });

  it("rejects a tampered payload", () => {
    const [body, sig] = mint(payload({ seats: 1 })).split(".");
    const forged = Buffer.from(JSON.stringify(payload({ seats: 5000 })), "utf8").toString("base64url");
    expect(verify(`${forged}.${sig}`)).toMatchObject({ ok: false, state: "invalid", reason: "bad-signature", features: [] });
    expect(body).not.toBe(forged);
  });

  it("rejects a tampered signature", () => {
    const [body, sig] = mint(payload()).split(".");
    const bytes = Buffer.from(sig, "base64url");
    bytes[0] ^= 1;
    expect(verify(`${body}.${bytes.toString("base64url")}`).reason).toBe("bad-signature");
  });

  it("rejects a token signed by a different key", () => {
    expect(verify(mint(payload(), other.privateKey)).reason).toBe("bad-signature");
  });

  it("rejects an unknown key id and the production keys when only test keys sign", () => {
    expect(verify(mint(payload({ kid: "nope" }))).reason).toBe("unknown-key");
    expect(verifyLicense(mint(payload()), NOW).reason).toBe("unknown-key");
    expect(verifyLicense(mint(payload({ kid: "k2" })), NOW).reason).toBe("bad-signature");
    expect(verifyLicense(mint(payload({ kid: "__proto__" })), NOW, KEYS).reason).toBe("unknown-key");
  });

  it("does not trust the checked-in e2e test key outside a test-flavoured compile (#1063)", () => {
    const e2e = JSON.parse(readFileSync(fileURLToPath(new URL("../test-vectors/e2e-test-key.json", import.meta.url)), "utf8")) as { kid: string; privateKeyPem: string };
    const token = mint(payload({ kid: e2e.kid }), createPrivateKey(e2e.privateKeyPem));
    expect(verifyLicense(token, NOW).reason).toBe("unknown-key");
    expect(Object.keys(PRODUCTION_PUBLIC_KEYS)).not.toContain(e2e.kid);
  });

  it("keeps unknown features out of the granted list", () => {
    const v = verify(mint(payload({ features: ["rbac", "teleport", "rbac"] })));
    expect(v.ok).toBe(true);
    expect(v.features).toEqual(["rbac"]);
    expect(v.unknownFeatures).toEqual(["teleport"]);
  });

  it("rejects malformed tokens", () => {
    for (const t of ["abc", "a.b.c", ".", "a.", ".b", "not base64!.also not", "e30.e30", `${Buffer.from("[]").toString("base64url")}.AAAA`]) {
      const v = verify(t);
      expect(v.ok, t).toBe(false);
      expect(v.state, t).toBe("invalid");
    }
    expect(verify("a.b.c").reason).toBe("malformed");
  });

  it("rejects payloads with wrong field types even when signed", () => {
    for (const bad of [
      { ...payload(), seats: "50" },
      { ...payload(), seats: 0 },
      { ...payload(), features: "rbac" },
      { ...payload(), features: [1] },
      { ...payload(), expires: "tomorrow" },
      { ...payload(), expires: "2026-11-01T00:00:00Z" },
      { ...payload(), id: "" },
      { ...payload(), customer: 7 },
    ]) {
      expect(verify(mint(bad)).reason).toBe("malformed");
    }
    expect(verify(mint({ ...payload(), v: 3 })).reason).toBe("unsupported-version");
  });

  it("rejects an issuedAt in the future beyond the clock skew", () => {
    const token = mint(payload({ issuedAt: "2027-03-01T00:00:00Z", expires: "2028-03-01T00:00:00Z" }));
    expect(verify(token, NOW)).toMatchObject({ ok: false, reason: "not-yet-valid" });
    const issued = Date.parse("2027-03-01T00:00:00Z");
    expect(verify(token, new Date(issued - DAY)).ok).toBe(true); // one day of skew is tolerated
    expect(verify(token, new Date(issued - DAY - 1)).reason).toBe("not-yet-valid");
  });

  it("answers missing for empty input", () => {
    expect(verify("")).toMatchObject({ ok: false, state: "none", reason: "missing" });
    expect(verify("   ")).toMatchObject({ state: "none" });
  });

  it("uses the production key by default and ships only a public key", () => {
    expect(Object.keys(PRODUCTION_PUBLIC_KEYS)).toContain("k2");
    expect(verifyLicense(mint(payload({ kid: "k2" })), NOW).ok).toBe(false);
  });

  it("does not trust the retired key k1", () => {
    expect(Object.keys(PRODUCTION_PUBLIC_KEYS)).not.toContain("k1");
    expect(Object.keys(PRODUCTION_PUBLIC_KEYS)).toEqual(["k2"]);
    expect(verifyLicense(mint(payload({ kid: "k1" })), NOW).reason).toBe("unknown-key");
  });

  it("commits a k2 public key that parses as an Ed25519 SPKI key", () => {
    const key = createPublicKey({ key: Buffer.from(PRODUCTION_PUBLIC_KEYS.k2, "base64"), format: "der", type: "spki" });
    expect(key.asymmetricKeyType).toBe("ed25519");
  });
});

describe("loadLicense and hasFeature", () => {
  const token = mint(payload());

  it("grants nothing without the environment variables", () => {
    expect(loadLicense({}, NOW, KEYS)).toMatchObject({ ok: false, state: "none", source: "none" });
    for (const f of ENTERPRISE_FEATURES) expect(hasFeature(f, {}, NOW, KEYS)).toBe(false);
  });

  it("reads ZERO_LICENSE", () => {
    const env = { ZERO_LICENSE: ` ${token}\n` };
    expect(loadLicense(env, NOW, KEYS)).toMatchObject({ ok: true, source: "env" });
    expect(hasFeature("rbac", env, NOW, KEYS)).toBe(true);
    expect(hasFeature("scim", env, NOW, KEYS)).toBe(false);
  });

  it("reads ZERO_LICENSE_FILE", () => {
    const dir = mkdtempSync(join(tmpdir(), "0ent-"));
    const file = join(dir, "license.txt");
    writeFileSync(file, `${token}\n`);
    try {
      const env = { ZERO_LICENSE_FILE: file };
      expect(loadLicense(env, NOW, KEYS)).toMatchObject({ ok: true, source: "file" });
      expect(hasFeature("findings-server", env, NOW, KEYS)).toBe(true);
      expect(loadLicense({ ZERO_LICENSE_FILE: join(dir, "missing") }, NOW, KEYS)).toMatchObject({ ok: false, reason: "unreadable", source: "file" });
      writeFileSync(file, "x".repeat(20_000));
      expect(loadLicense(env, NOW, KEYS).reason).toBe("unreadable");
    } finally {
      unlinkSync(file);
      rmdirSync(dir);
    }
  });

  it("never reads the working directory", () => {
    // A license-like file in cwd is ignored: only the passed environment counts.
    expect(loadLicense({}, NOW, KEYS).state).toBe("none");
  });

  it("returns false for a name that is not a feature", () => {
    const env = { ZERO_LICENSE: token };
    expect(hasFeature("teleport" as never, env, NOW, KEYS)).toBe(false);
    expect(featureMode("teleport" as never, env, NOW, KEYS)).toBe("none");
  });

  it("stops paid writes after grace but keeps read-only mode", () => {
    const env = { ZERO_LICENSE: token };
    const exp = Date.parse("2027-12-01T00:00:00Z");
    expect(featureMode("rbac", env, new Date(exp + 5 * DAY), KEYS)).toBe("full");
    const late = new Date(exp + 31 * DAY);
    expect(featureMode("rbac", env, late, KEYS)).toBe("read-only");
    expect(hasFeature("rbac", env, late, KEYS)).toBe(false);
    expect(featureMode("scim", env, late, KEYS)).toBe("none");
  });
});

describe("requireFeature and assertFeature", () => {
  const token = mint(payload());
  it("is null when licensed", () => {
    expect(requireFeature("rbac", { ZERO_LICENSE: token }, NOW, KEYS)).toBeNull();
    expect(() => assertFeature("rbac", { ZERO_LICENSE: token }, NOW, KEYS)).not.toThrow();
  });
  it("tells the user where to get a key", () => {
    const m = requireFeature("rbac", {}, NOW, KEYS) ?? "";
    expect(m).toContain("needs an enterprise license");
    expect(m).toContain(ENTERPRISE_URL);
    expect(ENTERPRISE_URL).toBe("https://0.security/enterprise/");
  });
  it("explains a license that does not include the feature, is invalid or expired", () => {
    expect(requireFeature("scim", { ZERO_LICENSE: token }, NOW, KEYS)).toContain("does not include");
    expect(requireFeature("rbac", { ZERO_LICENSE: "junk" }, NOW, KEYS)).toContain("not valid");
    const late = new Date("2028-02-01T00:00:00Z");
    expect(requireFeature("rbac", { ZERO_LICENSE: token }, late, KEYS)).toContain("read-only");
  });
  it("throws a typed error", () => {
    expect(() => assertFeature("saml", {}, NOW, KEYS)).toThrow(EnterpriseLicenseError);
  });
});

describe("licenseStatus", () => {
  it("reports details without any secret", () => {
    const token = mint(payload());
    const s = licenseStatus({ ZERO_LICENSE: token }, NOW, KEYS);
    expect(s).toMatchObject({ state: "valid", customer: "Test Customer", seats: 25, features: ["findings-server", "rbac"], licenseId: "lic_test" });
    expect(s.daysToExpiry).toBe(319);
    const text = JSON.stringify(s) + formatLicenseStatus(s).join("\n");
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.split(".")[1]);
  });
  it("describes none, invalid, grace and expired", () => {
    expect(formatLicenseStatus(licenseStatus({}, NOW, KEYS)).join("\n")).toContain("free features only");
    expect(formatLicenseStatus(licenseStatus({ ZERO_LICENSE: "junk" }, NOW, KEYS)).join("\n")).toContain("not valid");
    const token = mint(payload());
    const grace = formatLicenseStatus(licenseStatus({ ZERO_LICENSE: token }, new Date("2027-12-10T00:00:00Z"), KEYS)).join("\n");
    expect(grace).toContain("Grace:");
    const expired = formatLicenseStatus(licenseStatus({ ZERO_LICENSE: token }, new Date("2028-03-01T00:00:00Z"), KEYS)).join("\n");
    expect(expired).toContain("Reads, export and verification still work");
  });
});

function payload2(over: Partial<LicensePayloadV2> = {}): LicensePayloadV2 {
  return {
    v: 2, id: "lic_t2", customer: "Test Customer", plan: "team", seats: 25, aud: ["cli", "hub"],
    entitlements: { saml: {}, ha: { nodes: 3 }, "future-thing": { repos: 200 } },
    issuedAt: "2026-12-01T00:00:00Z", nbf: "2026-12-01T00:00:00Z", expires: "2027-12-01T00:00:00Z", kid: "t1", rid: "rid_t2", ...over,
  };
}

describe("trial keys", () => {
  const ISSUED = "2027-01-15T12:00:00Z";
  const trialPayload = (over: Partial<LicensePayloadV2> = {}) =>
    payload2({ plan: "trial", entitlements: { rbac: {}, ha: {} }, issuedAt: ISSUED, nbf: ISSUED, expires: "2027-02-14T12:00:00Z", trial: true, org: "example-org", ...over });
  const lines = (token: string, now: Date) => formatLicenseStatus(licenseStatus({ ZERO_LICENSE: token }, now, KEYS));

  it("reads the trial markers and reports 30 days left on a fresh key", () => {
    const token = mint(trialPayload());
    expect(verify(token)).toMatchObject({ ok: true, state: "valid" });
    expect(licenseStatus({ ZERO_LICENSE: token }, NOW, KEYS)).toMatchObject({ trial: true, org: "example-org", trialExtended: false, daysLeft: 30 });
    const out = lines(token, NOW);
    expect(out[0]).toBe("License: trial, 30 days left");
    expect(out).toContain("Organisation: example-org");
    expect(lines(token, new Date("2027-02-13T13:00:00Z"))[0]).toBe("License: trial, 1 day left");
    expect(lines(token, new Date("2027-02-14T11:59:59Z"))[0]).toBe("License: trial, 1 day left");
  });

  it("is not a trial without the marker, and v1 never is", () => {
    expect(licenseStatus({ ZERO_LICENSE: mint(payload2()) }, NOW, KEYS)).toMatchObject({ trial: false, org: null, trialExtended: false });
    expect(licenseStatus({ ZERO_LICENSE: mint(payload()) }, NOW, KEYS).trial).toBe(false);
    expect(lines(mint(payload2()), NOW)[0]).toBe("License: valid");
    expect(licenseStatus({ ZERO_LICENSE: mint({ ...payload2(), trial: "yes" }) }, NOW, KEYS).trial).toBe(false);
  });

  it("keeps the 30-day grace, then read-only, with the same rules as any key", () => {
    const token = mint(trialPayload());
    const env = { ZERO_LICENSE: token };
    const exp = Date.parse("2027-02-14T12:00:00Z");
    const inGrace = new Date(exp + 5 * DAY);
    expect(lines(token, inGrace)[0]).toBe("License: trial, expired (grace)");
    expect(lines(token, inGrace).join("\n")).toContain("Grace:");
    expect(hasFeature("rbac", env, inGrace, KEYS)).toBe(true);
    const past = new Date(exp + GRACE_DAYS * DAY);
    expect(lines(token, past)[0]).toBe("License: trial, expired");
    expect(lines(token, past).join("\n")).toContain("Reads, export and verification still work");
    expect(featureMode("rbac", env, past, KEYS)).toBe("read-only");
    expect(verify(token, past)).toMatchObject({ ok: false, state: "expired", features: ["rbac", "ha"] });
  });

  it("shows an extension and ignores trial detail it does not understand", () => {
    const extended = mint(trialPayload({ expires: "2027-03-16T12:00:00Z", trialExtension: { reason: "review slipped", at: "2027-02-10T00:00:00Z" } }));
    expect(licenseStatus({ ZERO_LICENSE: extended }, NOW, KEYS)).toMatchObject({ trialExtended: true, daysLeft: 60 });
    expect(lines(extended, NOW)).toContain("Trial: extended once; no further extension.");
    const odd = mint({ ...trialPayload(), trialExtension: "x", org: 5, futureField: [1] });
    expect(verify(odd).ok).toBe(true);
    expect(licenseStatus({ ZERO_LICENSE: odd }, NOW, KEYS)).toMatchObject({ trial: true, org: null, trialExtended: false });
  });

  it("verifies offline with the new fields stripped, as an older build would read it", () => {
    // An older build never reads these names; removing them from the payload must not change the verdict.
    const full = verify(mint(trialPayload({ trialExtension: { reason: "r", at: ISSUED } })));
    const { trial: _t, org: _o, ...plain } = trialPayload();
    const old = verify(mint(plain));
    expect({ ok: old.ok, state: old.state, features: old.features, expires: old.expires }).toEqual({ ok: full.ok, state: full.state, features: full.features, expires: full.expires });
  });
});

describe("license v2", () => {
  it("grants known entitlements with limits and ignores unknown ones", () => {
    const v = verify(mint(payload2()));
    expect(v).toMatchObject({ ok: true, state: "valid", features: ["saml", "ha"], unknownFeatures: ["future-thing"] });
    expect(v.entitlements).toEqual({ saml: {}, ha: { nodes: 3 } });
    expect(entitlementLimit(v, "ha", "nodes")).toBe(3);
    expect(entitlementLimit(v, "ha", "repos")).toBeUndefined();
    expect(entitlementLimit(v, "future-thing", "repos")).toBeUndefined();
    expect(entitlementLimit(v, "__proto__", "x")).toBeUndefined();
  });

  it("defaults rid to the id and reports plan and rid in the status", () => {
    const { rid: _rid, ...noRid } = payload2();
    const env = { ZERO_LICENSE: mint(noRid) };
    expect(licenseStatus(env, NOW, KEYS)).toMatchObject({ plan: "team", rid: "lic_t2", licenseId: "lic_t2" });
    expect(licenseStatus({ ZERO_LICENSE: mint(payload()) }, NOW, KEYS)).toMatchObject({ plan: null, rid: "lic_test" });
  });

  it("refuses a token bound to another tenant and warns about an unbound one (#3775)", () => {
    const bound = mint({ ...payload2(), tenant: "org_a" });
    expect(verifyLicense(bound, NOW, KEYS, { tenant: "org_a" })).toMatchObject({ ok: true, binding: "bound" });
    expect(verifyLicense(bound, NOW, KEYS, { tenant: "org_b" })).toMatchObject({ ok: false, state: "invalid", reason: "tenant-mismatch", features: [] });
    expect(loadLicense({ ZERO_LICENSE: bound }, NOW, KEYS, { tenant: "org_b" }).reason).toBe("tenant-mismatch");
    const unbound = mint(payload2());
    expect(verifyLicense(unbound, NOW, KEYS, { tenant: "org_a" })).toMatchObject({ ok: true, binding: "unbound" });
    expect(verifyLicense(mint(payload()), NOW, KEYS, { tenant: "org_a" })).toMatchObject({ ok: true, binding: null });
    const status = licenseStatus({ ZERO_LICENSE: unbound }, NOW, KEYS);
    expect(status).toMatchObject({ tenant: null, binding: "unbound" });
    expect(formatLicenseStatus(status).join("\n")).toContain("not bound to an organisation");
    const boundStatus = licenseStatus({ ZERO_LICENSE: bound }, NOW, KEYS);
    expect(boundStatus).toMatchObject({ tenant: "org_a", binding: "bound" });
    expect(formatLicenseStatus(boundStatus)).toContain("Bound to: org_a");
    expect(formatLicenseStatus(boundStatus).join("\n")).not.toContain("not bound");
  });

  it("refuses a token whose audience omits the asking component", () => {
    const token = mint(payload2());
    expect(verifyLicense(token, NOW, KEYS, { audience: "hub" }).ok).toBe(true);
    expect(verifyLicense(token, NOW, KEYS, { audience: "brain" })).toMatchObject({ ok: false, reason: "audience-mismatch" });
    expect(verifyLicense(mint(payload()), NOW, KEYS, { audience: "brain" }).ok).toBe(true);
    expect(loadLicense({ ZERO_LICENSE: token }, NOW, KEYS, { audience: "runner" }).reason).toBe("audience-mismatch");
  });

  it("honours nbf within the clock skew and refuses it beyond", () => {
    expect(verify(mint(payload2({ nbf: "2027-01-15T20:00:00Z" }))).ok).toBe(true);
    expect(verify(mint(payload2({ nbf: "2027-01-20T00:00:00Z" })))).toMatchObject({ ok: false, reason: "not-yet-valid" });
  });

  it("keeps grace and read-only behaviour", () => {
    const token = mint(payload2());
    expect(verify(token, new Date("2027-12-20T00:00:00Z"))).toMatchObject({ ok: true, state: "grace" });
    expect(verify(token, new Date("2028-02-01T00:00:00Z"))).toMatchObject({ ok: false, state: "expired" });
    expect(featureMode("saml", { ZERO_LICENSE: token }, new Date("2028-02-01T00:00:00Z"), KEYS)).toBe("read-only");
    expect(hasFeature("saml", { ZERO_LICENSE: token }, NOW, KEYS)).toBe(true);
  });

  it("rejects malformed v2 payloads even when signed", () => {
    const bad: Record<string, unknown>[] = [
      { plan: "" }, { aud: [] }, { aud: "cli" }, { aud: [1] }, { nbf: "tomorrow" }, { nbf: "2027-12-01T00:00:00Z" }, { rid: "" }, { rid: 5 },
      { entitlements: [] }, { entitlements: null }, { entitlements: { saml: [] } }, { entitlements: { saml: { n: 1.5 } } }, { entitlements: { saml: { n: -1 } } }, { entitlements: { saml: { n: "1" } } },
    ];
    for (const over of bad) expect(verify(mint({ ...payload2(), ...over })), JSON.stringify(over)).toMatchObject({ ok: false, reason: "malformed" });
    const { nbf: _n, ...noNbf } = payload2();
    expect(verify(mint(noNbf)).reason).toBe("malformed");
    expect(verify(mint({ ...payload2(), v: 3 })).reason).toBe("unsupported-version");
  });

  it("passes the shared vectors", () => {
    const file = fileURLToPath(new URL("../test-vectors/license-vectors.json", import.meta.url));
    const doc = JSON.parse(readFileSync(file, "utf8")) as {
      defaultNow: string; keys: Record<string, string>; known: string[];
      cases: { name: string; token: string; now?: string; audience?: string; tenant?: string; expect: Record<string, unknown> }[];
    };
    expect(doc.known).toEqual([...ENTERPRISE_FEATURES]);
    expect(doc.cases.length).toBeGreaterThanOrEqual(15);
    for (const c of doc.cases) {
      const v = verifyLicense(c.token, new Date(c.now ?? doc.defaultNow), doc.keys, { ...(c.audience === undefined ? {} : { audience: c.audience }), ...(c.tenant === undefined ? {} : { tenant: c.tenant }) }) as unknown as Record<string, unknown> & { payload: Record<string, unknown> | null };
      const seen = { ...v, rid: v.payload ? (v.payload.v === 2 ? v.payload.rid : v.payload.id) : null, plan: v.payload?.plan ?? null, tenant: v.payload?.tenant ?? null };
      for (const [k, want] of Object.entries(c.expect)) expect(seen[k], `${c.name}: ${k}`).toEqual(want);
    }
  });

  it("keeps the vectors file in sync with its generator", () => {
    const gen = fileURLToPath(new URL("../test-vectors/generate.mjs", import.meta.url));
    expect(() => execFileSync(process.execPath, [gen, "--check"], { stdio: "pipe", timeout: 15_000 })).not.toThrow();
  });
});

describe("feature registry", () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  const vectors = JSON.parse(read("../test-vectors/license-vectors.json")) as { known: string[]; registry: unknown };

  it("names are unique, kebab case and each lists audiences and limit keys", () => {
    const names = FEATURE_REGISTRY.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    for (const f of FEATURE_REGISTRY) {
      expect(f.name).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
      expect(f.honouredBy.length).toBeGreaterThan(0);
      for (const a of f.honouredBy) expect(LICENSE_AUDIENCES as readonly string[]).toContain(a);
      for (const k of f.limits) expect(k).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/);
    }
    for (const must of ["findings-server", "saml", "scim", "rbac", "ha", "evidence-signing", "audit-chain", "retention", "audit-export", "siem-push", "bb-managed", "bb-runner", "org-scans", "managed-runs", "fleet", "sso", "org-roles", "org-audit", "policy-distribution", "ticket-sync", "evidence-countersign", "bitbucket-native", "brain"]) expect(names).toContain(must);
  });

  it("keeps the original names first and in order", () => {
    expect(ENTERPRISE_FEATURES.slice(0, 8)).toEqual(["findings-server", "rbac", "scim", "saml", "evidence-signing", "audit-chain", "retention", "ha"]);
  });

  it("matches the tool registry and the shared vectors file", async () => {
    const tool = (await import("../tools/feature-registry.mjs")) as { FEATURE_REGISTRY: unknown };
    expect(JSON.parse(JSON.stringify(FEATURE_REGISTRY))).toEqual(tool.FEATURE_REGISTRY);
    expect(vectors.registry).toEqual(JSON.parse(JSON.stringify(FEATURE_REGISTRY)));
    expect(vectors.known).toEqual([...ENTERPRISE_FEATURES]);
  });

  it("documents every name in FEATURES.md", () => {
    const doc = read("../FEATURES.md");
    for (const f of FEATURE_REGISTRY) {
      expect(doc, f.name).toContain(`\`${f.name}\``);
      for (const k of f.limits) expect(doc, `${f.name}.${k}`).toContain(`\`${k}\``);
    }
  });

  it("grants a v2 token with fleet and managed-runs limits and still ignores unknown names", () => {
    const v = verify(mint(payload2({ entitlements: { fleet: { repos: 300, seats: 50 }, "managed-runs": { runsPerMonth: 4000 }, "from-tomorrow": {} } })));
    expect(v).toMatchObject({ ok: true, features: ["fleet", "managed-runs"], unknownFeatures: ["from-tomorrow"] });
    expect(entitlementLimit(v, "fleet", "seats")).toBe(50);
    expect(entitlementLimit(v, "managed-runs", "runsPerMonth")).toBe(4000);
  });
});

describe("module hygiene", () => {
  const src = fileURLToPath(new URL(".", import.meta.url));
  const sources = readdirSync(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

  it("imports no network client and makes no network call", () => {
    for (const file of sources) {
      const text = readFileSync(join(src, file), "utf8");
      expect(text, file).not.toMatch(/from\s+["'](node:)?(http|https|http2|net|tls|dns|dgram|undici)["']/);
      expect(text, file).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket/);
    }
  });

  it("starts every source file with the license header", () => {
    for (const file of sources) {
      expect(readFileSync(join(src, file), "utf8").split("\n")[0], file).toContain("enterprise/LICENSE");
    }
  });
});

describe("issue-license tool", () => {
  it("signs a token the verifier accepts, without printing the key", () => {
    const dir = mkdtempSync(join(tmpdir(), "0ent-issue-"));
    const keyFile = join(dir, "k.pem");
    writeFileSync(keyFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const tool = fileURLToPath(new URL("../tools/issue-license.mjs", import.meta.url));
    try {
      const file = join(dir, "c.json");
      writeFileSync(file, JSON.stringify({ customer: "Acme Test", tenant: "org_acme", plan: "team", seats: 10, aud: ["cli"], entitlements: { rbac: {}, "audit-chain": {} }, expires: "2027-12-01T00:00:00Z" }));
      const out = execFileSync(process.execPath, [tool, "--key", keyFile, "--customer-file", file, "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
      unlinkSync(file);
      const v = verify(out.trim());
      expect(v).toMatchObject({ ok: true, state: "valid", binding: "bound" });
      expect(v.features).toEqual(["rbac", "audit-chain"]);
      expect(v.payload).toMatchObject({ customer: "Acme Test", seats: 10, kid: "t1", tenant: "org_acme" });
      expect(out).not.toContain("PRIVATE KEY");
    } finally {
      unlinkSync(keyFile);
      rmdirSync(dir);
    }
  });
});

describe("issuing and revoking tools", () => {
  const tools = (n: string) => fileURLToPath(new URL(`../tools/${n}`, import.meta.url));
  const run = (tool: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [tools(tool), ...args], { encoding: "utf8", timeout: 15_000, env: { ...process.env, ...env } });
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "0ent-tools-"));
    const keyFile = join(dir, "k.pem");
    writeFileSync(keyFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const write = (name: string, data: unknown) => {
      const f = join(dir, name);
      writeFileSync(f, typeof data === "string" ? data : JSON.stringify(data));
      return f;
    };
    return { dir, keyFile, write, done: () => rmSync(dir, { recursive: true, force: true }) };
  };
  const customer = { customer: "Acme Test", tenant: "org_acme", plan: "team", seats: 10, aud: ["cli", "hub"], entitlements: { saml: {}, ha: { nodes: 3 }, "bb-managed": { repos: 200 } }, term: "annual" };

  it("issues a v2 token from a customer file that the verifier accepts", () => {
    const t = setup();
    try {
      const r = run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("c.json", customer), "--issued", "2026-12-01T00:00:00Z", "--kid", "t1", "--id", "lic_x"]);
      expect(r.status, r.stderr).toBe(0);
      const v = verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub" });
      expect(v).toMatchObject({ ok: true, state: "valid", features: ["saml", "ha", "bb-managed"], unknownFeatures: [], expires: "2028-01-05T00:00:00Z" });
      expect(v.payload).toMatchObject({ v: 2, id: "lic_x", rid: "lic_x", plan: "team", nbf: "2026-12-01T00:00:00Z", aud: ["cli", "hub"], tenant: "org_acme" });
      expect(v.binding).toBe("bound");
      expect(verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub", tenant: "org_acme" }).ok).toBe(true);
      expect(verifyLicense(r.stdout.trim(), NOW, KEYS, { audience: "hub", tenant: "org_other" })).toMatchObject({ ok: false, state: "invalid", reason: "tenant-mismatch" });
      expect(entitlementLimit(v, "ha", "nodes")).toBe(3);
      expect(r.stdout + r.stderr).not.toContain("PRIVATE KEY");
    } finally {
      t.done();
    }
  });

  it("issues a monthly term of 35 days and an explicit rid and expiry", () => {
    const t = setup();
    try {
      const month = run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("m.json", { ...customer, term: "monthly" }), "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"]);
      expect(verify(month.stdout.trim()).expires).toBe("2027-01-05T00:00:00Z");
      const exp = run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("e.json", { ...customer, term: undefined, expires: "2027-06-01T00:00:00Z", rid: "rid_9" }), "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"]);
      expect(verify(exp.stdout.trim()).payload).toMatchObject({ rid: "rid_9", expires: "2027-06-01T00:00:00Z" });
    } finally {
      t.done();
    }
  });

  it("no longer issues v1 tokens, which cannot carry the organisation binding", () => {
    const t = setup();
    try {
      const r = run("issue-license.mjs", ["--key", t.keyFile, "--customer", "Old Co", "--seats", "3", "--features", "ha,rbac", "--expires", "2027-12-01T00:00:00Z", "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"]);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("v1 tokens are no longer issued");
    } finally {
      t.done();
    }
  });

  it("refuses a customer file without a valid tenant binding", () => {
    const t = setup();
    try {
      for (const tenant of [undefined, "", "has space", 42, "x".repeat(129)]) {
        const r = run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("t.json", { ...customer, tenant }), "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"]);
        expect(r.status, String(tenant)).toBe(2);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("tenant");
      }
      expect(run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("t.json", customer), "--tenant", "org_x"]).status).toBe(2);
    } finally {
      t.done();
    }
  });

  it("rejects bad customer files", () => {
    const t = setup();
    try {
      const bad: Record<string, unknown>[] = [
        { plan: undefined }, { seats: 0 }, { aud: [] }, { aud: ["nowhere"] }, { entitlements: {} }, { entitlements: { Bad_Name: {} } },
        { entitlements: { saml: { n: -1 } } }, { entitlements: { saml: 3 } }, { term: "weekly" }, { term: undefined }, { expires: "2027-06-01T00:00:00Z" }, { nbf: "2090-01-01T00:00:00Z" },
      ];
      for (const over of bad) {
        const r = run("issue-license.mjs", ["--key", t.keyFile, "--customer-file", t.write("b.json", { ...customer, ...over }), "--issued", "2026-12-01T00:00:00Z"]);
        expect(r.status, JSON.stringify(over)).toBe(2);
        expect(r.stdout).toBe("");
      }
    } finally {
      t.done();
    }
  });

  it("never reads a key from the environment and never prints one", () => {
    const t = setup();
    try {
      const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const env = { ZERO_LICENSE_KEY: pem, ZERO_SIGNING_KEY: pem, ZERO_PRIVATE_KEY: pem, ZERO_LICENSE_PRIVATE_KEY: pem };
      for (const [tool, args] of [["issue-license.mjs", ["--customer-file", t.write("c.json", customer)]], ["sign-revocations.mjs", ["--kid", "t1", "--seq", "1", "--revoke", "a@2027-01-01T00:00:00Z"]]] as const) {
        const r = run(tool, args as unknown as string[], env);
        expect(r.status, tool).toBe(2);
        expect(r.stdout + r.stderr).not.toContain("PRIVATE KEY");
        expect(readFileSync(tools(tool), "utf8"), tool).not.toMatch(/process\.env/);
      }
      expect(readFileSync(tools("license-lib.mjs"), "utf8")).not.toMatch(/process\.env/);
    } finally {
      t.done();
    }
  });

  it("signs a revocation list that verifies and rejects tampering and other keys", () => {
    const t = setup();
    try {
      const pubFile = t.write("k.pub.b64", `${pub(pair)}\n`);
      const entries = t.write("r.json", { entries: [{ rid: "lic_b", effective: "2027-03-01T00:00:00Z" }, { rid: "lic_a", effective: "2027-02-01T00:00:00Z" }] });
      const r = run("sign-revocations.mjs", ["--key", t.keyFile, "--kid", "t1", "--seq", "4", "--entries", entries, "--revoke", "lic_c@2027-04-01T00:00:00Z", "--revoke", "lic_a@2027-05-01T00:00:00Z", "--issued", "2027-01-10T00:00:00Z"]);
      expect(r.status, r.stderr).toBe(0);
      const token = r.stdout.trim();
      const [p] = token.split(".");
      expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({
        v: 1, kind: "revocations", kid: "t1", seq: 4, issuedAt: "2027-01-10T00:00:00Z",
        entries: [{ rid: "lic_a", effective: "2027-02-01T00:00:00Z" }, { rid: "lic_b", effective: "2027-03-01T00:00:00Z" }, { rid: "lic_c", effective: "2027-04-01T00:00:00Z" }],
      });
      const ok = run("sign-revocations.mjs", ["--verify", t.write("list.txt", token), "--pub", pubFile]);
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("seq 4");
      const flipped = token.slice(0, 5) + (token[5] === "A" ? "B" : "A") + token.slice(6);
      expect(run("sign-revocations.mjs", ["--verify", t.write("bad.txt", flipped), "--pub", pubFile]).status).toBe(2);
      expect(run("sign-revocations.mjs", ["--verify", t.write("list2.txt", token), "--pub", t.write("o.pub", `${pub(other)}\n`)]).status).toBe(2);
    } finally {
      t.done();
    }
  });

  it("rejects bad revocation input", () => {
    const t = setup();
    try {
      const base = ["--key", t.keyFile, "--kid", "t1"];
      for (const args of [
        [...base, "--seq", "0", "--revoke", "a@2027-01-01T00:00:00Z"],
        [...base, "--seq", "1", "--revoke", "a@tomorrow"],
        [...base, "--seq", "1", "--revoke", "a"],
        [...base, "--seq", "1"],
        ["--kid", "t1", "--seq", "1", "--revoke", "a@2027-01-01T00:00:00Z"],
      ]) expect(run("sign-revocations.mjs", args).status, args.join(" ")).toBe(2);
      const empty = run("sign-revocations.mjs", [...base, "--seq", "2", "--entries", t.write("e.json", { entries: [] })]);
      expect(empty.status, empty.stderr).toBe(0);
    } finally {
      t.done();
    }
  });

  it("refuses an unknown entitlement name or limit key unless --allow-unknown is given", () => {
    const t = setup();
    try {
      const base = ["--key", t.keyFile, "--issued", "2026-12-01T00:00:00Z", "--kid", "t1"];
      const unknownName = t.write("n.json", { ...customer, entitlements: { saml: {}, "future-thing": {} } });
      const refused = run("issue-license.mjs", [...base, "--customer-file", unknownName]);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain("unknown entitlement \"future-thing\"");
      expect(refused.stderr).toContain("--allow-unknown");
      const unknownKey = t.write("k.json", { ...customer, entitlements: { fleet: { widgets: 3 } } });
      const badKey = run("issue-license.mjs", [...base, "--customer-file", unknownKey]);
      expect(badKey.status).toBe(2);
      expect(badKey.stderr).toContain("limit \"widgets\" is not accepted by \"fleet\"");
      const allowed = run("issue-license.mjs", [...base, "--customer-file", unknownName, "--allow-unknown"]);
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(verify(allowed.stdout.trim())).toMatchObject({ ok: true, features: ["saml"], unknownFeatures: ["future-thing"] });
    } finally {
      t.done();
    }
  });
});
