// Licensed under the 0security Enterprise License. See enterprise/LICENSE. Offline: the signing key is generated in memory.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";

import { ENTERPRISE_URL, FREE_TEAM_SEATS, GRACE_DAYS, seatDenial, teamSeats } from "./index.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-15T12:00:00Z");
const pair = generateKeyPairSync("ed25519");
const KEYS = { t1: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };

function mint(p: Record<string, unknown>, key: KeyObject = pair.privateKey): string {
  const bytes = Buffer.from(JSON.stringify(p), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, key).toString("base64url")}`;
}
const v1 = (over: Record<string, unknown> = {}) => ({ v: 1, id: "lic_test", customer: "Test", seats: 25, features: ["rbac"], issuedAt: "2026-12-01T00:00:00Z", expires: "2027-12-01T00:00:00Z", kid: "t1", ...over });
const v2 = (over: Record<string, unknown> = {}) => ({ v: 2, id: "lic_test", customer: "Test", plan: "team", seats: 25, aud: ["cli"], entitlements: { rbac: {} }, issuedAt: "2026-12-01T00:00:00Z", nbf: "2026-12-01T00:00:00Z", expires: "2027-12-01T00:00:00Z", kid: "t1", ...over });
const seats = (token: string | undefined, now = NOW) => teamSeats(token === undefined ? {} : { ZERO_LICENSE: token }, now, KEYS);

describe("teamSeats", () => {
  it("allows the free number with no key", () => {
    expect(seats(undefined)).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "none" });
    expect(FREE_TEAM_SEATS).toBe(5);
  });
  it("takes the seats of a valid v1 token that grants rbac", () => {
    expect(seats(mint(v1()))).toMatchObject({ allowed: 25, source: "license", state: "valid", graceEndsAt: null });
  });
  it("never lets a valid key lower the free allowance: seats below 5 give 5, seats above 5 are the cap", () => {
    expect(seats(mint(v1({ seats: 3 })))).toMatchObject({ allowed: 5, source: "license" });
    expect(seats(mint(v2({ entitlements: { rbac: { seats: 2 } } })))).toMatchObject({ allowed: 5, source: "license" });
    expect(seats(mint(v1({ seats: 6 })))).toMatchObject({ allowed: 6, source: "license" });
  });
  it("keeps the free number for a genuine key without rbac", () => {
    expect(seats(mint(v1({ features: ["findings-server"] })))).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "valid" });
  });
  it("takes the seats of a valid v2 token for the cli, a seats limit on rbac first, and ignores one for other components", () => {
    expect(seats(mint(v2()))).toMatchObject({ allowed: 25, source: "license" });
    expect(seats(mint(v2({ entitlements: { rbac: { seats: 7 } } })))).toMatchObject({ allowed: 7, source: "license" });
    expect(seats(mint(v2({ aud: ["hub"] })))).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "invalid" });
  });
  it("grants nothing to a key without seats, because it does not verify", () => {
    const { seats: _drop, ...noSeats } = v1();
    expect(seats(mint(noSeats))).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "invalid" });
    expect(seats(mint(v1({ seats: 0 })))).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "invalid" });
  });
  it("falls back to the free number for a forged or unreadable key", () => {
    const other = generateKeyPairSync("ed25519");
    expect(seats(mint(v1(), other.privateKey)).source).toBe("free");
    expect(seats("junk").source).toBe("free");
  });
  it("keeps the licensed seats through the grace period, then returns to the free number", () => {
    const expires = Date.parse("2027-12-01T00:00:00Z");
    const token = mint(v1());
    expect(seats(token, new Date(expires + DAY))).toMatchObject({ allowed: 25, source: "license", state: "grace", graceEndsAt: new Date(expires + GRACE_DAYS * DAY).toISOString() });
    expect(seats(token, new Date(expires + (GRACE_DAYS + 1) * DAY))).toMatchObject({ allowed: FREE_TEAM_SEATS, source: "free", state: "expired" });
  });
});

describe("seatDenial", () => {
  const free = seats(undefined);
  it("allows up to the cap and refuses the next account, naming the feature and both pages", () => {
    expect(seatDenial(0, free)).toBeNull();
    expect(seatDenial(4, free)).toBeNull();
    const refusal = seatDenial(5, free)!;
    expect(refusal).toContain("up to 5 accounts");
    expect(refusal).toContain("`rbac`");
    expect(refusal).toContain("https://docs.0.security/server-mode/#free-and-paid");
    expect(refusal).toContain(ENTERPRISE_URL);
    expect(seatDenial(9, free)).not.toBeNull();
  });
  it("uses the licensed seats", () => {
    const lic = seats(mint(v1({ seats: 8 })));
    expect(seatDenial(7, lic)).toBeNull();
    expect(seatDenial(8, lic)).toContain("all 8 seats");
    expect(seatDenial(8, lic)).toContain(ENTERPRISE_URL);
  });
  it("says why when a license lapsed or is in grace", () => {
    const expires = Date.parse("2027-12-01T00:00:00Z");
    const token = mint(v1({ seats: 8 }));
    expect(seatDenial(8, seats(token, new Date(expires + DAY)))).toContain("grace period");
    expect(seatDenial(8, seats(token, new Date(expires + 40 * DAY)))).toContain("has expired");
    expect(seatDenial(5, seats("junk"))).toContain("not valid");
  });
  it("mentions no price", () => {
    expect(seatDenial(5, free)).not.toMatch(/[$€£]|\bCHF\b|\bper (user|seat)\b/i);
  });
});
