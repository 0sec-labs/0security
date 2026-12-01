import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { TeamUserTable } from "@0/engine/storage";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TeamAuth, TeamAuthError, hashTeamPassword, type TeamConfig } from "./team-auth.js";
import { applyTestLicense } from "./__fixtures__/test-license.js";
import { teamSeatLimit } from "../enterprise-bridge.js";

const origin = "http://127.0.0.1:48123";
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
let dir: string; let server: Server | undefined; let restore: (() => void) | undefined; let hash: string;
const opened: TeamAuth[] = [];
beforeAll(async () => { hash = await hashTeamPassword("correct horse battery"); });
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-seat-cap-")); });
afterEach(async () => {
  restore?.(); restore = undefined;
  for (const auth of opened.splice(0)) auth.closeStore();
  if (server) { const active = server; server = undefined; active.closeAllConnections(); await new Promise<void>(resolve => active.close(() => resolve())); }
  rmSync(dir, { recursive: true, force: true });
});

async function provider() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "k", alg: "RS256", use: "sig" };
  let issuer = ""; let nonce = ""; let subject = "person";
  server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/.well-known/openid-configuration") return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` }));
    if (req.url === "/keys") return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url === "/token") {
      for await (const part of req) void part;
      return res.end(JSON.stringify({ id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(issuer).setAudience("client").setSubject(subject).setIssuedAt().setExpirationTime("5m").sign(privateKey) }));
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve)); issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { issuer, nonce: (value: string) => { nonce = value; }, subject: (value: string) => { subject = value; } };
}

/** A workspace with `count` accounts that can sign in with OIDC (subjects `sub-0`...), the first an owner. */
async function workspace(count: number, jit = true) {
  const mock = await provider();
  const cfg: TeamConfig = {
    workspace: { id: "cap", name: "Cap" },
    users: Array.from({ length: count }, (_, i) => ({ id: `user-${i}`, name: `User ${i}`, role: i === 0 ? "owner" as const : "viewer" as const, oidcSub: `sub-${i}` })),
    oidc: { issuer: mock.issuer, clientId: "client", redirectUri: `${origin}/api/team/auth/callback`, ...(jit ? { jit: { role: "viewer" as const } } : {}) },
  };
  const auth = new TeamAuth({ origin, config: cfg }); opened.push(auth); auth.attachStore(new TeamUserTable(join(dir, "data.db")));
  const signIn = async (subject: string) => {
    mock.subject(subject);
    const begin = await auth.beginSSO(); const url = new URL(begin.url); mock.nonce(url.searchParams.get("nonce")!);
    return auth.callback(new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), { headers: { cookie: begin.setCookie.split(";")[0]! } });
  };
  return { auth, signIn };
}
const add = (auth: TeamAuth, id: string) => auth.addMember({ id, name: id, role: "viewer", passwordHash: hash });
const refusal = (run: () => unknown): TeamAuthError => { try { run(); } catch (error) { return error as TeamAuthError; } throw new Error("expected a refusal"); };

describe("free edition: one account", () => {
  it("refuses the second account naming the feature, the docs page and the enterprise page", async () => {
    const { auth } = await workspace(1, false);
    expect(auth.seatUsage()).toMatchObject({ used: 1, allowed: 1, source: "free", atLimit: true });
    const error = refusal(() => add(auth, "second"));
    expect(error.statusCode).toBe(403);
    expect(error.reason).toBe("seat_limit");
    expect(error.message).toContain("`rbac`");
    expect(error.message).toContain("https://docs.0.security/server-mode/#free-and-paid");
    expect(error.message).toContain("https://0.security/enterprise/");
    expect(auth.lookupUser("second")).toBeNull();
  });

  it("lets existing accounts sign in when the workspace already holds more than the free number", async () => {
    const { auth, signIn } = await workspace(4, false);
    expect(auth.seatUsage()).toMatchObject({ used: 4, allowed: 1, atLimit: true });
    for (const i of [0, 1, 3]) expect((await signIn(`sub-${i}`)).user.userId).toBe(`user-${i}`);
    expect(refusal(() => add(auth, "late")).reason).toBe("seat_limit");
  });
});

describe("licensed seats", () => {
  it("stops exactly at the seats of a v1 token, for password, SCIM and OIDC accounts alike", async () => {
    restore = applyTestLicense(["rbac"], { seats: 3 });
    expect(teamSeatLimit()).toMatchObject({ allowed: 3, source: "license", state: "valid" });
    const { auth, signIn } = await workspace(1);
    add(auth, "second");
    expect(auth.seatUsage()).toMatchObject({ used: 2, allowed: 3, atLimit: false });
    expect((await signIn("newcomer")).provisioned).toBe(true);
    expect(auth.seatUsage()).toMatchObject({ used: 3, allowed: 3, source: "license", atLimit: true });
    // Over the cap: every path refuses, and each message names the number and the enterprise page.
    for (const refused of [refusal(() => add(auth, "fourth")), refusal(() => auth.scimCreate({ userName: "s", name: "S", externalId: null, email: null, active: true }))]) {
      expect(refused.reason).toBe("seat_limit");
      expect(refused.message).toContain("all 3 seats");
      expect(refused.message).toContain("https://0.security/enterprise/");
    }
    await expect(signIn("another-newcomer")).rejects.toMatchObject({ statusCode: 403, reason: "seat_limit" });
    expect(auth.seatsUsed()).toBe(3);
    expect((await signIn("newcomer")).provisioned).toBe(false);
  });

  it("frees a seat when an account is disabled and takes it back when the account is switched on", async () => {
    restore = applyTestLicense(["rbac"], { seats: 2 });
    const { auth } = await workspace(1, false);
    const made = auth.scimCreate({ userName: "s0", name: "S0", externalId: null, email: null, active: true });
    expect(auth.seatsUsed()).toBe(2);
    auth.scimUpdate(made.id, { active: false });
    expect(auth.seatsUsed()).toBe(1);
    auth.scimCreate({ userName: "s1", name: "S1", externalId: null, email: null, active: true });
    expect(refusal(() => auth.scimUpdate(made.id, { active: true })).reason).toBe("seat_limit");
  });

  it("gives a key that does not verify the free number", async () => {
    const before = process.env.ZERO_LICENSE; process.env.ZERO_LICENSE = "not-a-license";
    try {
      expect(teamSeatLimit()).toMatchObject({ allowed: 1, source: "free", state: "invalid" });
      const { auth } = await workspace(1, false);
      expect(refusal(() => add(auth, "second")).message).toContain("not valid");
    } finally { if (before === undefined) delete process.env.ZERO_LICENSE; else process.env.ZERO_LICENSE = before; }
  });

  it("keeps the seats during the 30-day grace after expiry", async () => {
    restore = applyTestLicense(["rbac"], { seats: 3, issuedAt: iso(Date.now() - 60 * DAY), expires: iso(Date.now() - 5 * DAY) });
    expect(teamSeatLimit()).toMatchObject({ allowed: 3, source: "license", state: "grace" });
    const { auth } = await workspace(2, false);
    expect(add(auth, "third").userId).toBe("third");
    expect(refusal(() => add(auth, "fourth")).message).toContain("grace period");
  });

  it("returns to the free number after grace, stops new accounts, and never locks an existing one out", async () => {
    restore = applyTestLicense(["rbac"], { seats: 8, issuedAt: iso(Date.now() - 90 * DAY), expires: iso(Date.now() - 40 * DAY) });
    expect(teamSeatLimit()).toMatchObject({ allowed: 1, source: "free", state: "expired" });
    const { auth, signIn } = await workspace(6);
    expect(auth.seatUsage()).toMatchObject({ used: 6, allowed: 1, atLimit: true });
    for (const i of [0, 3, 5]) expect((await signIn(`sub-${i}`)).user.userId).toBe(`user-${i}`);
    expect(refusal(() => add(auth, "late")).message).toContain("has expired");
    await expect(signIn("stranger")).rejects.toBeInstanceOf(TeamAuthError);
    expect(auth.seatsUsed()).toBe(6);
  });

  it("does not lift the free number for a genuine key that lacks rbac", async () => {
    restore = applyTestLicense(["findings-server"], { seats: 9 });
    expect(teamSeatLimit()).toMatchObject({ allowed: 1, source: "free", state: "valid" });
  });
});
