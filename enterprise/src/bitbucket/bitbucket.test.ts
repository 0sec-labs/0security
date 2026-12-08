// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BITBUCKET_NATIVE_FEATURE, bitbucketNativeRefusal } from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const pair = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const KEYS = { t1: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const EXPIRES = "2027-12-01T00:00:00Z";

function token(features: string[], key = pair.privateKey): string {
  const bytes = Buffer.from(JSON.stringify({ v: 1, id: "lic_bb", customer: "Test", seats: 5, features, issuedAt: "2026-12-01T00:00:00Z", expires: EXPIRES, kid: "t1" }), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, key).toString("base64url")}`;
}
const at = (offsetDays: number) => new Date(Date.parse(EXPIRES) + offsetDays * DAY);
const env = (features: string[] = [BITBUCKET_NATIVE_FEATURE]) => ({ ZERO_LICENSE: token(features) });

describe("bitbucket-native gate", () => {
  it("allows a valid license", () => expect(bitbucketNativeRefusal(env(), at(-10), KEYS)).toBeNull());
  it("allows during grace", () => expect(bitbucketNativeRefusal(env(), at(5), KEYS)).toBeNull());
  it("refuses past grace, naming the expiry date and the enterprise page", () => {
    const m = bitbucketNativeRefusal(env(), at(60), KEYS);
    expect(m).toMatch(/expired on 2027-12-01/);
    expect(m).toContain("https://0.security/enterprise/");
    expect(m).toContain("bitbucket-native");
  });
  it("refuses without a license and says what stays free", () => {
    const m = bitbucketNativeRefusal({}, at(-10), KEYS);
    expect(m).toMatch(/^bitbucket-native: The native Bitbucket integration needs an enterprise license/);
    expect(m).toContain("https://0.security/enterprise/");
    expect(m).toMatch(/Bitbucket Pipelines template.*stay free/);
  });
  it("refuses a license that lacks the name", () => expect(bitbucketNativeRefusal(env(["rbac"]), at(-10), KEYS)).toMatch(/does not include/));
  it("refuses a forged key and a key signed by another pair", () => {
    expect(bitbucketNativeRefusal({ ZERO_LICENSE: token([BITBUCKET_NATIVE_FEATURE], other.privateKey) }, at(-10), KEYS)).toMatch(/not valid \(bad-signature\)/);
    expect(bitbucketNativeRefusal(env(), at(-10), { other: KEYS.t1 })).toMatch(/not valid/);
  });
});
