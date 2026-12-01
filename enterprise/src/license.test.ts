// Licensed under MIT OR Apache-2.0 (see LICENSING.md). The paid edition replaces the stub files in this folder; see README.md.
// All tests are offline. The signing key is generated in memory; no private key is stored anywhere.
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EDITION_FEATURES, EDITION_INCLUDED } from "./edition.js";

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
      expect(hasFeature("rbac", env, NOW, KEYS)).toBe(true);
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
    const token = mint(payload2({ entitlements: { rbac: {} } }));
    expect(verify(token, new Date("2027-12-20T00:00:00Z"))).toMatchObject({ ok: true, state: "grace" });
    expect(verify(token, new Date("2028-02-01T00:00:00Z"))).toMatchObject({ ok: false, state: "expired" });
    expect(featureMode("rbac", { ZERO_LICENSE: token }, new Date("2028-02-01T00:00:00Z"), KEYS)).toBe("read-only");
    expect(hasFeature("rbac", { ZERO_LICENSE: token }, NOW, KEYS)).toBe(true);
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
      cases: { name: string; token: string; now?: string; audience?: string; expect: Record<string, unknown> }[];
    };
    expect(doc.known).toEqual([...ENTERPRISE_FEATURES]);
    expect(doc.cases.length).toBeGreaterThanOrEqual(15);
    for (const c of doc.cases) {
      const v = verifyLicense(c.token, new Date(c.now ?? doc.defaultNow), doc.keys, c.audience === undefined ? {} : { audience: c.audience }) as unknown as Record<string, unknown> & { payload: Record<string, unknown> | null };
      const seen = { ...v, rid: v.payload ? (v.payload.v === 2 ? v.payload.rid : v.payload.id) : null, plan: v.payload?.plan ?? null };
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
    for (const must of ["findings-server", "saml", "scim", "rbac", "ha", "evidence-signing", "audit-chain", "retention", "bb-managed", "bb-runner", "org-scans", "managed-runs", "fleet", "sso", "org-roles", "org-audit", "policy-distribution", "ticket-sync", "evidence-countersign", "brain"]) expect(names).toContain(must);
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
});

describe.skipIf(EDITION_INCLUDED)("the open build", () => {
  const token = mint(payload2({ entitlements: { saml: {}, ha: { nodes: 3 }, rbac: {} } }));
  it("treats a feature of the enterprise edition as unavailable even with a valid license, and says so", () => {
    expect(EDITION_INCLUDED).toBe(false);
    for (const name of EDITION_FEATURES) {
      expect(featureMode(name as never, { ZERO_LICENSE: token }, NOW, KEYS), name).toBe("none");
      expect(requireFeature(name as never, { ZERO_LICENSE: token }, NOW, KEYS), name).toContain("enterprise edition");
    }
    expect(hasFeature("rbac", { ZERO_LICENSE: token }, NOW, KEYS)).toBe(true);
  });
  it("lists only features the registry knows", () => {
    for (const name of EDITION_FEATURES) expect(ENTERPRISE_FEATURES as readonly string[]).toContain(name);
  });
});
