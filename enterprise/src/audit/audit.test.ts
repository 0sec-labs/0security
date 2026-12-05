// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Offline. The signing key is generated in memory; no private key is stored anywhere.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUDIT_FEATURES, auditAnchorRefusal, auditExportRefusal, auditProofRefusal, auditPruneRefusal, siemPushRefusal } from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const pair = generateKeyPairSync("ed25519");
const KEYS = { t1: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const EXPIRES = "2027-12-01T00:00:00Z";

function token(features: string[]): string {
  const bytes = Buffer.from(JSON.stringify({ v: 1, id: "lic_audit", customer: "Test", seats: 5, features, issuedAt: "2026-12-01T00:00:00Z", expires: EXPIRES, kid: "t1" }), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, pair.privateKey).toString("base64url")}`;
}
const at = (offsetDays: number) => new Date(Date.parse(EXPIRES) + offsetDays * DAY);
const env = (features: string[] = [...AUDIT_FEATURES]) => ({ ZERO_LICENSE: token(features) });

describe("audit license gates", () => {
  it("names the two audit features", () => {
    expect([...AUDIT_FEATURES]).toEqual(["audit-chain", "retention"]);
  });

  it("allows both while the license is valid", () => {
    expect(auditProofRefusal(env(), at(-10), KEYS)).toBeNull();
    expect(auditPruneRefusal(env(), at(-10), KEYS)).toBeNull();
  });

  it("allows both during the grace period", () => {
    expect(auditProofRefusal(env(), at(5), KEYS)).toBeNull();
    expect(auditPruneRefusal(env(), at(5), KEYS)).toBeNull();
  });

  it("past grace, refuses prune with the expiry date but still allows the proof export", () => {
    expect(auditPruneRefusal(env(), at(60), KEYS)).toMatch(/expired on 2027-12-01/);
    expect(auditProofRefusal(env(), at(60), KEYS)).toBeNull();
  });

  it("refuses both without a license", () => {
    expect(auditProofRefusal({}, at(-10), KEYS)).toMatch(/license/);
    expect(auditPruneRefusal({}, at(-10), KEYS)).toMatch(/license/);
  });

  it("refuses a feature the license does not list", () => {
    expect(auditPruneRefusal(env(["audit-chain"]), at(-10), KEYS)).toMatch(/license/);
    expect(auditProofRefusal(env(["retention"]), at(-10), KEYS)).toMatch(/license/);
  });

  it("refuses a token signed by an untrusted key", () => {
    expect(auditPruneRefusal(env(), at(-10), { other: KEYS.t1 })).not.toBeNull();
  });
});

describe("audit export and SIEM push gates", () => {
  const URL_TEXT = "https://0.security/enterprise/";
  const both = ["audit-export", "siem-push"];

  it("allow both with a valid license and in grace", () => {
    for (const d of [-10, 5]) {
      expect(auditExportRefusal(env(both), at(d), KEYS)).toBeNull();
      expect(siemPushRefusal(env(both), at(d), KEYS)).toBeNull();
    }
  });

  it("past grace the push stops with a clear message and the export keeps working", () => {
    expect(siemPushRefusal(env(both), at(60), KEYS)).toMatch(/expired on 2027-12-01.*SIEM push.*stopped.*local audit log/);
    expect(siemPushRefusal(env(both), at(60), KEYS)).toContain(URL_TEXT);
    expect(auditExportRefusal(env(both), at(60), KEYS)).toBeNull();
  });

  it("refuse without a license, naming the feature and the enterprise page", () => {
    expect(auditExportRefusal({}, at(-10), KEYS)).toMatch(/^Audit log export needs an enterprise license.*https:\/\/0\.security\/enterprise\//);
    expect(siemPushRefusal({}, at(-10), KEYS)).toMatch(/^The SIEM push needs an enterprise license.*https:\/\/0\.security\/enterprise\//);
  });

  it("each needs its own entitlement", () => {
    expect(auditExportRefusal(env(["siem-push", "audit-chain"]), at(-10), KEYS)).toMatch(/does not include audit log export/);
    expect(siemPushRefusal(env(["audit-export"]), at(-10), KEYS)).toMatch(/does not include the SIEM push/);
  });

  it("refuse a forged or untrusted key and a garbage token", () => {
    expect(auditExportRefusal(env(both), at(-10), { other: KEYS.t1 })).toMatch(/not valid/);
    expect(siemPushRefusal(env(both), at(-10), { other: KEYS.t1 })).toMatch(/not valid/);
    const forged = env(both).ZERO_LICENSE.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect(siemPushRefusal({ ZERO_LICENSE: forged }, at(-10), KEYS)).not.toBeNull();
    expect(auditExportRefusal({ ZERO_LICENSE: "nonsense" }, at(-10), KEYS)).not.toBeNull();
  });
});

describe("audit-anchor gate", () => {
  it("allows with the entitlement, also after expiry, and refuses without it", () => {
    expect(auditAnchorRefusal(env(["audit-anchor"]), at(-10), KEYS)).toBeNull();
    expect(auditAnchorRefusal(env(["audit-anchor"]), at(60), KEYS)).toBeNull();
    expect(auditAnchorRefusal({}, at(-10), KEYS)).toMatch(/^Audit timestamp anchoring needs an enterprise license.*https:\/\/0\.security\/enterprise\//);
    expect(auditAnchorRefusal(env(["audit-export", "audit-chain"]), at(-10), KEYS)).toMatch(/does not include audit timestamp anchoring/);
  });
});
