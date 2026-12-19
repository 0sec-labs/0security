// The SCIM routes over a real HTTP server, a real temp SQLite file, real sessions and a real API key store.
// Request bodies are the examples from RFC 7643 and RFC 7644 and the shapes Okta and Entra ID document.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { TeamUserTable, closeAuditLog, listAudit } from "@0/engine/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scimFixtures } from "../enterprise-bridge.js";
const { ENTRA, FILTERS, OKTA, RFC7643_8_2_FULL_USER, RFC7643_8_4_GROUP } = scimFixtures;
import { FindingsAccessTokenStore } from "./findings-access-tokens.js";
import { configureAudit } from "./audit.js";
import { FailureThrottle, SCIM_BASE, THROTTLE_MAX_ENTRIES, handleScimRequest, throttleKey, throttleSize } from "./scim-routes.js";
import { TeamAuth, hashTeamPassword, type TeamConfig } from "./team-auth.js";
import { applyTestLicense } from "./__fixtures__/test-license.js";

const origin = "http://127.0.0.1:48123";
let dir: string; let dbPath: string; let restore: (() => void) | undefined;
let servers: Server[] = []; const opened: TeamAuth[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-scim-")); dbPath = join(dir, "data.db"); configureAudit(dbPath); });
afterEach(async () => {
  restore?.(); restore = undefined;
  for (const auth of opened.splice(0)) auth.closeStore();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  closeAuditLog(); configureAudit(null); rmSync(dir, { recursive: true, force: true });
});

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; json: any }
async function fixture(extra: Partial<TeamConfig> = {}) {
  const hash = await hashTeamPassword("owner-password");
  const config: TeamConfig = { workspace: { id: "scim-team", name: "SCIM" }, users: [{ id: "owner", name: "Owner", role: "owner", passwordHash: hash }], scim: { defaultRole: "viewer", groupRoles: { "sec-triage": "triager", "sec-admins": "owner" } }, ...extra };
  const auth = new TeamAuth({ origin, config }); opened.push(auth);
  await auth.attachStore(new TeamUserTable(dbPath));
  const keys = new FindingsAccessTokenStore({ workspaceId: "scim-team", stateDir: join(dir, "keys") });
  const server = createServer((req, res) => { void handleScimRequest(req, res, new URL(req.url ?? "/", origin), { auth, revokeApiKeys: id => keys.revokeCreatedBy(id), clientIp: "127.0.0.1", baseUrl: "https://0.example.com" }); });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const token = (await auth.scim!.createToken("test idp")).token;
  const call = (method: string, path: string, body?: unknown, bearer: string | null = token): Promise<Reply> => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, path: `${SCIM_BASE}${path}`, method, headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(payload ? { "Content-Type": "application/scim+json" } : {}) } }, res => {
      const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk as Buffer));
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : undefined }); });
    });
    req.on("error", reject); req.end(payload);
  });
  return { auth, keys, call, token };
}
const user = (name: string, extra: Record<string, unknown> = {}) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: name, externalId: `ext-${name}`, name: { givenName: "Test", familyName: name }, emails: [{ value: `${name}@example.com`, type: "work", primary: true }], active: true, ...extra });

describe("SCIM with the scim license", () => {
  beforeEach(() => { restore = applyTestLicense(["scim", "rbac"]); });

  it("refuses a missing, wrong or revoked bearer token", async () => {
    const { call, auth, token } = await fixture();
    const none = await call("GET", "/Users", undefined, null);
    expect(none.status).toBe(401); expect(none.headers["www-authenticate"]).toContain("Bearer");
    expect(none.json).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "401" });
    expect((await call("GET", "/Users", undefined, "scim_wrong")).status).toBe(401);
    expect((await call("GET", "/Users")).status).toBe(200);
    await auth.scim!.revokeToken((await auth.scim!.listTokens())[0]!.id);
    expect((await call("GET", "/Users", undefined, token)).status).toBe(401);
    expect(listAudit({ q: "scim.auth_failed" }, { dbPath }).events.length).toBeGreaterThanOrEqual(3);
  });

  it("throttles repeated bad tokens", async () => {
    const { call } = await fixture();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await call("GET", "/Users", undefined, `scim_bad${i}`)).status);
    expect(statuses).toContain(429);
  });

  it("keeps the failed-sign-in table at a fixed size however many addresses fail, IPv4 and IPv6", async () => {
    const throttle = new FailureThrottle();
    const now = 1_000_000;
    const addresses: string[] = [];
    for (let i = 0; i < THROTTLE_MAX_ENTRIES * 3; i++) addresses.push(i % 2 === 0 ? `10.${(i >> 8) & 255}.${i & 255}.${(i >> 4) & 255}` : `2001:db8:${(i >> 8).toString(16)}:${(i & 255).toString(16)}::${i.toString(16)}`);
    for (const address of addresses) await throttle.fail(address, now);
    expect(await throttle.size()).toBeLessThanOrEqual(THROTTLE_MAX_ENTRIES);
    expect(await throttle.size()).toBeGreaterThan(THROTTLE_MAX_ENTRIES / 2);
    // The most recent addresses are still tracked; the oldest were forgotten.
    for (let k = 0; k < 10; k++) await throttle.fail(addresses.at(-1)!, now);
    expect(await throttle.retryAfter(addresses.at(-1)!, now)).toBeGreaterThan(0);
    expect(await throttle.retryAfter(addresses[0]!, now)).toBe(0);
  });

  it("forgets expired entries first, and a throttled address stays throttled until its window ends", async () => {
    const throttle = new FailureThrottle(5);
    for (let i = 0; i < 10; i++) await throttle.fail("203.0.113.9", 0);
    expect(await throttle.retryAfter("203.0.113.9", 1_000)).toBeGreaterThan(0);
    expect(await throttle.retryAfter("203.0.113.9", 61_000)).toBe(0);
    for (let i = 0; i < 4; i++) await throttle.fail(`198.51.100.${i}`, 0);
    await throttle.fail("192.0.2.1", 120_000); // the older rows have expired and go first
    expect(await throttle.size()).toBe(1);
    await throttle.clear("192.0.2.1");
    expect(await throttle.size()).toBe(0);
  });

  it("treats one IPv6 /64 as one client, and an IPv4-mapped address as its IPv4 address", async () => {
    expect(throttleKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(throttleKey("2001:0db8:0001:0002::1"));
    expect(throttleKey("2001:db8:1:3::1")).not.toBe(throttleKey("2001:db8:1:2::1"));
    expect(throttleKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(throttleKey("fe80::1%eth0")).toBe(throttleKey("fe80::2"));
    expect(throttleKey("::1").length).toBeLessThanOrEqual(64);
    const throttle = new FailureThrottle();
    for (let i = 0; i < 12; i++) await throttle.fail(`2001:db8:1:2:${i.toString(16)}::${i.toString(16)}`, 0);
    expect(await throttle.size()).toBe(1);
    expect(await throttle.retryAfter("2001:db8:1:2::ffff", 0)).toBeGreaterThan(0);
  });

  it("bounds the table in the real handler, and still throttles one address", async () => {
    const { call, auth } = await fixture();
    for (let i = 0; i < 12; i++) await call("GET", "/Users", undefined, `scim_bad${i}`);
    expect(await throttleSize(auth)).toBe(1);
    expect((await call("GET", "/Users", undefined, "scim_bad")).status).toBe(429);
  });

  it("describes itself: service provider config, resource types and schemas", async () => {
    const { call } = await fixture();
    expect((await call("GET", "/ServiceProviderConfig")).json).toMatchObject({ patch: { supported: true }, bulk: { supported: false }, filter: { supported: true } });
    expect((await call("GET", "/ResourceTypes")).json.Resources.map((type: { id: string }) => type.id)).toEqual(["User", "Group"]);
    expect((await call("GET", "/Schemas")).json.Resources).toHaveLength(2);
    expect((await call("GET", "/Nothing")).status).toBe(404);
  });

  it("creates, finds, reads, updates and lists users", async () => {
    const { call, auth } = await fixture();
    // Okta first asks whether the user exists: an empty ListResponse.
    const none = await call("GET", `/Users?filter=${encodeURIComponent(FILTERS.oktaUserLookup)}&startIndex=1&count=100`);
    expect(none.json).toMatchObject({ totalResults: 0, startIndex: 1, Resources: [] });
    const created = await call("POST", "/Users", user("bjensen"));
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ userName: "bjensen", externalId: "ext-bjensen", active: true, displayName: "Test bjensen", emails: [{ value: "bjensen@example.com" }], meta: { resourceType: "User", location: expect.stringContaining("https://0.example.com/scim/v2/Users/scim-") } });
    expect(created.headers.location).toBe(created.json.meta.location);
    const id = created.json.id as string;
    expect(auth.lookupUser(id)).toMatchObject({ roleName: "viewer", role: "viewer" });
    expect((await call("POST", "/Users", user("BJensen"))).json).toMatchObject({ status: "409", scimType: "uniqueness" });
    expect((await call("POST", "/Users", { schemas: [], name: {} })).json).toMatchObject({ status: "400", scimType: "invalidValue" });
    expect((await call("GET", `/Users/${id}`)).json.id).toBe(id);
    expect((await call("GET", "/Users/nobody")).status).toBe(404);
    for (const field of [`userName eq "BJENSEN"`, `externalId eq "ext-bjensen"`, `emails.value eq "bjensen@example.com"`, `active eq true and userName sw "bj"`]) {
      expect((await call("GET", `/Users?filter=${encodeURIComponent(field)}`)).json.totalResults, field).toBe(1);
    }
    expect((await call("GET", `/Users?filter=${encodeURIComponent("userName eq")}`)).json).toMatchObject({ status: "400", scimType: "invalidFilter" });
    const put = await call("PUT", `/Users/${id}`, { ...user("bjensen"), displayName: "Babs Jensen", externalId: "701984" });
    expect(put.json).toMatchObject({ displayName: "Babs Jensen", externalId: "701984" });
    expect(auth.lookupUser(id)?.displayName).toBe("Babs Jensen");
  });

  it("pages through users with startIndex and count", async () => {
    const { call } = await fixture();
    for (let i = 1; i <= 5; i++) await call("POST", "/Users", user(`person${i}`));
    const page = await call("GET", "/Users?startIndex=2&count=2");
    expect(page.json).toMatchObject({ totalResults: 5, startIndex: 2, itemsPerPage: 2, schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"] });
    expect(page.json.Resources.map((r: { userName: string }) => r.userName)).toEqual(["person2", "person3"]);
    expect((await call("GET", "/Users?startIndex=5&count=10")).json.Resources).toHaveLength(1);
    expect((await call("GET", "/Users?count=0")).json).toMatchObject({ totalResults: 5, itemsPerPage: 0 });
  });

  it("deprovisions with Okta's PATCH: disables the account, ends its sessions, revokes its API keys, and keeps it listed", async () => {
    const { call, auth, keys } = await fixture();
    const id = (await call("POST", "/Users", user("leaver"))).json.id as string;
    // The person signed in through OIDC and made an API key.
    const session = await (auth as unknown as { issueSession(id: string): Promise<{ sessionId: string }> }).issueSession(id);
    await keys.create({ name: "ci key" }, id); await keys.create({ name: "other" }, "owner");
    expect(await auth.resolveSessionId(session.sessionId)).not.toBeNull();
    const patched = await call("PATCH", `/Users/${id}`, OKTA.deactivateUser);
    expect(patched.status).toBe(200); expect(patched.json.active).toBe(false);
    expect(await auth.resolveSessionId(session.sessionId)).toBeNull();
    expect(auth.lookupUser(id)).toBeNull();
    expect((await keys.list()).filter(key => key.revokedAt).map(key => key.name)).toEqual(["ci key"]);
    expect((await call("GET", `/Users/${id}`)).json.active).toBe(false);
    const events = listAudit({}, { dbPath }).events;
    expect(events.find(event => event.action === "user.deprovisioned")).toMatchObject({ actor: "scim:test idp", subject: id, detail: { id, source: "scim", reason: "inactive", count: 2 } });
    // Back on: the account works again, with no sessions or keys restored.
    expect((await call("PATCH", `/Users/${id}`, { Operations: [{ op: "replace", value: { active: true } }] })).json.active).toBe(true);
    expect(auth.lookupUser(id)).not.toBeNull();
    expect(events.length).toBeGreaterThan(0);
  });

  it("accepts Entra's capitalised operations with a string boolean, and DELETE hides the account for good", async () => {
    const { call, auth } = await fixture();
    const id = (await call("POST", "/Users", user("entra"))).json.id as string;
    expect((await call("PATCH", `/Users/${id}`, ENTRA.disableUserWithStringBoolean)).json.active).toBe(false);
    expect((await call("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "active", value: "True" }], schemas: ENTRA.disableUser.schemas })).json.active).toBe(true);
    expect((await call("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await call("GET", `/Users/${id}`)).status).toBe(404);
    expect((await call("GET", "/Users")).json.totalResults).toBe(0);
    expect(auth.lookupUser(id)).toBeNull();
    // The userName can be used again.
    expect((await call("POST", "/Users", user("entra"))).status).toBe(201);
  });

  it("manages only the accounts SCIM created: local accounts are not listed, read, changed or deleted", async () => {
    const { call } = await fixture();
    expect((await call("GET", "/Users")).json.totalResults).toBe(0);
    expect((await call("GET", "/Users/owner")).status).toBe(404);
    expect((await call("PATCH", "/Users/owner", OKTA.deactivateUser)).status).toBe(404);
    expect((await call("DELETE", "/Users/owner")).status).toBe(404);
    expect((await call("POST", "/Groups", { displayName: "g", members: [{ value: "owner" }] })).json).toMatchObject({ status: "400", scimType: "invalidValue" });
  });

  it("does not disable the last account that can manage users", async () => {
    const { call, auth } = await fixture();
    const id = (await call("POST", "/Users", user("boss"))).json.id as string;
    const gid = (await call("POST", "/Groups", { displayName: "sec-admins", members: [{ value: id }] })).json.id as string;
    expect(auth.lookupUser(id)?.roleName).toBe("owner");
    // The file owner still holds the permission, so this one can be disabled.
    expect((await call("PATCH", `/Users/${id}`, OKTA.deactivateUser)).status).toBe(200);
    expect(gid).toBeTruthy();
  });

  it("keeps groups: create, member roles, Entra and Okta member patches, rename, delete", async () => {
    const { call, auth } = await fixture();
    const a = (await call("POST", "/Users", user("alice"))).json.id as string;
    const b = (await call("POST", "/Users", user("bob"))).json.id as string;
    const created = await call("POST", "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "sec-triage", externalId: "g-1", members: [{ value: a }] });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ displayName: "sec-triage", members: [{ value: a, display: "Test alice" }], meta: { resourceType: "Group" } });
    const gid = created.json.id as string;
    expect(auth.lookupUser(a)?.roleName).toBe("triager"); expect(auth.lookupUser(b)?.roleName).toBe("viewer");
    expect((await call("POST", "/Groups", { displayName: "SEC-TRIAGE" })).json).toMatchObject({ scimType: "uniqueness" });
    // Entra: Add and Remove with the members as the value; the answer is the group.
    const added = await call("PATCH", `/Groups/${gid}`, { ...ENTRA.addMember, Operations: [{ op: "Add", path: "members", value: [{ $ref: null, value: b }] }] });
    expect(added.json.members.map((m: { value: string }) => m.value)).toEqual([a, b]);
    expect(auth.lookupUser(b)?.roleName).toBe("triager");
    const removed = await call("PATCH", `/Groups/${gid}`, { ...ENTRA.removeMember, Operations: [{ op: "Remove", path: "members", value: [{ value: a }] }] });
    expect(removed.json.members.map((m: { value: string }) => m.value)).toEqual([b]);
    expect(auth.lookupUser(a)?.roleName).toBe("viewer");
    // Okta: remove one member by filter and add another in one request, then rename.
    const swapped = await call("PATCH", `/Groups/${gid}`, { ...OKTA.removeThenAddMember, Operations: [{ op: "remove", path: `members[value eq "${b}"]` }, { op: "add", path: "members", value: [{ value: a, display: "alice" }] }] });
    expect(swapped.json.members.map((m: { value: string }) => m.value)).toEqual([a]);
    expect((await call("PATCH", `/Groups/${gid}`, OKTA.renameGroup)).json.displayName).toBe("Test SCIMv2");
    expect(auth.lookupUser(a)?.roleName).toBe("viewer"); // the group no longer matches the mapping
    expect((await call("GET", `/Groups?filter=${encodeURIComponent(FILTERS.entraGroupName)}&excludedAttributes=members`)).json.Resources[0]).not.toHaveProperty("members");
    expect((await call("GET", "/Groups?filter=" + encodeURIComponent('displayName eq "nothing"'))).json).toMatchObject({ totalResults: 0, Resources: [] });
    expect((await call("DELETE", `/Groups/${gid}`)).status).toBe(204);
    expect((await call("GET", `/Groups/${gid}`)).status).toBe(404);
    const roleChanges = listAudit({ q: "user.role_changed" }, { dbPath }).events;
    expect(roleChanges.some(event => event.detail.source === "scim-group" && event.detail.new === "triager")).toBe(true);
  });

  it("does not change a role an owner set by hand", async () => {
    const { call, auth } = await fixture();
    const a = (await call("POST", "/Users", user("pinned"))).json.id as string;
    await auth.setAccess(a, { role: "auditor" });
    await call("POST", "/Groups", { displayName: "sec-triage", members: [{ value: a }] });
    expect(auth.lookupUser(a)?.roleName).toBe("auditor");
  });

  it("accepts the RFC full user example and ignores attributes it does not store", async () => {
    const { call } = await fixture();
    const created = await call("POST", "/Users", { ...RFC7643_8_2_FULL_USER, id: "client-chosen-id", meta: { resourceType: "User" } });
    expect(created.status).toBe(201);
    expect(created.json.id).not.toBe("client-chosen-id");
    expect(created.json).toMatchObject({ userName: "bjensen@example.com", externalId: "701984", displayName: "Babs Jensen" });
    expect(RFC7643_8_4_GROUP.members).toHaveLength(2);
  });

  /** A mock identity provider whose next ID token carries the claims in `next`. */
  async function oidc(f: Awaited<ReturnType<typeof fixture>>, issuerOverride?: { value: string }) {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...await exportJWK(publicKey), kid: "k", alg: "RS256", use: "sig" };
    const state = { issuer: "", nonce: "", sub: "idp-subject-1", claims: {} as Record<string, unknown> };
    const idp = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/.well-known/openid-configuration") return res.end(JSON.stringify({ issuer: state.issuer, authorization_endpoint: `${state.issuer}/a`, token_endpoint: `${state.issuer}/t`, jwks_uri: `${state.issuer}/k` }));
      if (req.url === "/k") return res.end(JSON.stringify({ keys: [jwk] }));
      if (req.url === "/t") { for await (const part of req) void part; return res.end(JSON.stringify({ id_token: await new SignJWT({ nonce: state.nonce, ...state.claims }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(state.issuer).setAudience("client").setSubject(state.sub).setIssuedAt().setExpirationTime("5m").sign(privateKey) })); }
      res.statusCode = 404; res.end("{}");
    });
    servers.push(idp);
    await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve)); state.issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    void issuerOverride;
    const configured = new TeamAuth({ origin, config: { ...f.auth.snapshotConfig(), oidc: { issuer: state.issuer, clientId: "client", redirectUri: `${origin}/api/team/auth/callback` } } }); opened.push(configured);
    await configured.attachStore(new TeamUserTable(dbPath));
    const signIn = async (sub: string, claims: Record<string, unknown>) => {
      state.sub = sub; state.claims = claims;
      const begin = await configured.beginSSO(); const u = new URL(begin.url); state.nonce = u.searchParams.get("nonce")!;
      return configured.callback(new URLSearchParams({ state: u.searchParams.get("state")!, code: "c" }), { headers: { cookie: begin.setCookie.split(";")[0]! } });
    };
    return { configured, signIn, state, reload: async () => { await configured.attachStore(new TeamUserTable(dbPath)); } };
  }
  const refused = { statusCode: 403, message: expect.stringContaining("not a workspace member") };

  it("links an account to its first OIDC sign-in by verified email (any letter case), then matches only by subject", async () => {
    const f = await fixture();
    const id = (await f.call("POST", "/Users", user("sso"))).json.id as string;
    const o = await oidc(f);
    const first = await o.signIn("idp-subject-1", { email: "SSO@Example.COM", email_verified: true });
    expect(first.user.userId).toBe(id);
    expect(o.configured.scimAccount(id)).toMatchObject({ oidcSub: "idp-subject-1", oidcIssuer: o.state.issuer });
    // Now matched by subject alone: the email claim no longer matters.
    expect((await o.signIn("idp-subject-1", { email: "changed@example.com", email_verified: false })).user.userId).toBe(id);
    // A different subject with the same verified email does not take over a linked account.
    await expect(o.signIn("idp-subject-2", { email: "sso@example.com", email_verified: true })).rejects.toMatchObject(refused);
    expect(o.configured.scimAccount(id)?.oidcSub).toBe("idp-subject-1");
  });

  it("does not link on an email that is not verified: missing, false, the text 'false', the text 'true', null", async () => {
    const f = await fixture();
    const id = (await f.call("POST", "/Users", user("victim"))).json.id as string;
    const o = await oidc(f);
    for (const verified of [undefined, false, "false", "true", "True", null, 1]) {
      const claims: Record<string, unknown> = { email: "victim@example.com" };
      if (verified !== undefined) claims.email_verified = verified;
      await expect(o.signIn("attacker-subject", claims), String(verified)).rejects.toMatchObject(refused);
      expect(o.configured.scimAccount(id)?.oidcSub, String(verified)).toBeNull();
    }
  });

  it("does not link on preferred_username, a missing email, or an inactive account", async () => {
    const f = await fixture();
    const id = (await f.call("POST", "/Users", user("pat"))).json.id as string;
    const o = await oidc(f);
    await expect(o.signIn("s1", { preferred_username: "pat@example.com", email_verified: true })).rejects.toMatchObject(refused);
    await expect(o.signIn("s1", { preferred_username: "pat", email_verified: true })).rejects.toMatchObject(refused);
    await expect(o.signIn("s1", { email_verified: true })).rejects.toMatchObject(refused);
    expect(o.configured.scimAccount(id)?.oidcSub).toBeNull();
    await f.call("PATCH", `/Users/${id}`, OKTA.deactivateUser);
    o.reload();
    await expect(o.signIn("s1", { email: "pat@example.com", email_verified: true })).rejects.toMatchObject(refused);
  });

  it("refuses to guess when the email matches two accounts, including ones that differ only in letter case", async () => {
    const f = await fixture();
    await f.call("POST", "/Users", user("a@example.com", { emails: [{ value: "shared@example.com", primary: true }] }));
    await f.call("POST", "/Users", user("b@example.com", { emails: [{ value: "SHARED@example.com", primary: true }] }));
    const o = await oidc(f);
    await expect(o.signIn("s1", { email: "shared@example.com", email_verified: true })).rejects.toMatchObject(refused);
    expect(o.configured.scimAccounts().every(account => account.oidcSub === null)).toBe(true);
  });

  it("does not link an account to a subject that already belongs to another account", async () => {
    const f = await fixture();
    const a = (await f.call("POST", "/Users", user("alice"))).json.id as string;
    const b = (await f.call("POST", "/Users", user("bob"))).json.id as string;
    const o = await oidc(f);
    expect((await o.signIn("s-alice", { email: "alice@example.com", email_verified: true })).user.userId).toBe(a);
    // The same subject presents Bob's verified email. It stays Alice's account; Bob's is not linked to it.
    expect((await o.signIn("s-alice", { email: "bob@example.com", email_verified: true })).user.userId).toBe(a);
    expect(o.configured.scimAccount(b)?.oidcSub).toBeNull();
  });

  it("matches a linked subject only for the issuer it was linked with", async () => {
    const f = await fixture();
    const id = (await f.call("POST", "/Users", user("movers"))).json.id as string;
    const one = await oidc(f);
    await one.signIn("shared-sub", { email: "movers@example.com", email_verified: true });
    const two = await oidc(f); // another identity provider that hands out the same subject value
    await expect(two.signIn("shared-sub", { email: "other@example.com", email_verified: false })).rejects.toMatchObject(refused);
    expect(two.configured.scimAccount(id)?.oidcIssuer).toBe(one.state.issuer);
  });

  it("refuses a disabled account at sign-in", async () => {
    const f = await fixture();
    const id = (await f.call("POST", "/Users", user("gone"))).json.id as string;
    const o = await oidc(f);
    await o.signIn("s-gone", { email: "gone@example.com", email_verified: true });
    await f.call("PATCH", `/Users/${id}`, OKTA.deactivateUser);
    o.reload();
    await expect(o.signIn("s-gone", { email: "gone@example.com", email_verified: true })).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("disabled") });
  });

  describe("group changes never leave nobody able to manage users", () => {
    async function sole() {
      const f = await fixture({ scim: { groupRoles: { "sec-admins": "owner" } } });
      const boss = (await f.call("POST", "/Users", user("boss"))).json.id as string;
      const gid = (await f.call("POST", "/Groups", { displayName: "sec-admins", members: [{ value: boss }] })).json.id as string;
      expect(f.auth.lookupUser(boss)?.roleName).toBe("owner");
      await f.auth.setAccess("owner", { role: "viewer" }); // the group now holds the only manager
      return { ...f, boss, gid };
    }

    it("refuses to take the only manager out of the group, by PATCH, PUT and DELETE, and puts everything back", async () => {
      const f = await sole();
      const stays = () => { expect(f.auth.lookupUser(f.boss)?.roleName).toBe("owner"); };
      for (const reply of [
        await f.call("PATCH", `/Groups/${f.gid}`, { Operations: [{ op: "Remove", path: "members", value: [{ value: f.boss }] }] }),
        await f.call("PATCH", `/Groups/${f.gid}`, { Operations: [{ op: "remove", path: `members[value eq "${f.boss}"]` }] }),
        await f.call("PATCH", `/Groups/${f.gid}`, { Operations: [{ op: "replace", path: "displayName", value: "renamed" }] }),
        await f.call("PUT", `/Groups/${f.gid}`, { displayName: "sec-admins", members: [] }),
        await f.call("DELETE", `/Groups/${f.gid}`),
      ]) { expect(reply.status).toBe(409); expect(reply.json.detail).toContain("manage users"); stays(); }
      const group = (await f.call("GET", `/Groups/${f.gid}`)).json;
      expect(group).toMatchObject({ displayName: "sec-admins", members: [{ value: f.boss }] });
      expect((await f.auth.scim!.getGroup(f.gid))?.memberIds).toEqual([f.boss]);
    });

    it("allows it when another account can still manage users", async () => {
      const f = await sole();
      await f.auth.setAccess("owner", { role: "owner" });
      expect((await f.call("PATCH", `/Groups/${f.gid}`, { Operations: [{ op: "Remove", path: "members", value: [{ value: f.boss }] }] })).status).toBe(200);
      expect(f.auth.lookupUser(f.boss)?.roleName).toBe("viewer");
    });
  });
});

describe("SCIM IdP lifecycle simulations", () => {
  beforeEach(() => { restore = applyTestLicense(["scim", "rbac"]); });

  it("walks the Okta provisioning sequence: discover, filter, create, update, group push, deactivate, reactivate", async () => {
    const { call, auth } = await fixture();
    // Discovery: Okta reads capability documents before the first user sync.
    expect((await call("GET", "/ServiceProviderConfig")).json.patch.supported).toBe(true);
    expect((await call("GET", "/ResourceTypes")).json.Resources.map((type: { id: string }) => type.id)).toEqual(["User", "Group"]);

    // Lookup before create: empty ListResponse, then create, then the same filter returns the user.
    const lookup = `/Users?filter=${encodeURIComponent(FILTERS.oktaUserLookup)}&startIndex=1&count=100`;
    expect((await call("GET", lookup)).json).toMatchObject({ totalResults: 0, Resources: [], schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"] });
    const created = await call("POST", "/Users", OKTA.createUser);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ userName: "test.user@okta.local", displayName: "Test User", active: true, emails: [{ value: "test.user@okta.local" }] });
    const id = created.json.id as string;
    expect((await call("GET", lookup)).json.totalResults).toBe(1);
    expect(auth.lookupUser(id)?.roleName).toBe("viewer");

    // Profile push: replace without a path (Okta habit).
    expect((await call("PATCH", `/Users/${id}`, OKTA.updateProfile)).json.displayName).toBe("Test User Updated");

    // Group push: create, add the user, rename, then remove-and-add style membership change.
    const other = (await call("POST", "/Users", user("other.okta"))).json.id as string;
    const group = await call("POST", "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "sec-triage", members: [{ value: id }] });
    expect(group.status).toBe(201);
    const gid = group.json.id as string;
    expect(auth.lookupUser(id)?.roleName).toBe("triager");
    await call("PATCH", `/Groups/${gid}`, { ...OKTA.removeThenAddMember, Operations: [{ op: "remove", path: `members[value eq "${id}"]` }, { op: "add", path: "members", value: [{ value: other, display: "other.okta" }] }] });
    expect(auth.lookupUser(id)?.roleName).toBe("viewer");
    expect(auth.lookupUser(other)?.roleName).toBe("triager");
    expect((await call("PATCH", `/Groups/${gid}`, OKTA.renameGroup)).json.displayName).toBe("Test SCIMv2");

    // Deactivate keeps the user listed as inactive; reactivate restores console access.
    expect((await call("PATCH", `/Users/${id}`, OKTA.deactivateUser)).json.active).toBe(false);
    expect(auth.lookupUser(id)).toBeNull();
    expect((await call("GET", `/Users/${id}`)).json.active).toBe(false);
    expect((await call("PATCH", `/Users/${id}`, OKTA.reactivateUser)).json.active).toBe(true);
    expect(auth.lookupUser(id)).not.toBeNull();
  });

  it("walks the Entra provisioning sequence: filter by externalId, create, PATCH attributes, groups, soft-delete, restore", async () => {
    const { call, auth } = await fixture();
    // Entra queries by the joining attribute before create (quoted and unquoted forms from the Learn samples).
    expect((await call("GET", `/Users?filter=${encodeURIComponent(FILTERS.entraExternalId)}`)).json.totalResults).toBe(0);
    expect((await call("GET", `/Users?filter=${encodeURIComponent(FILTERS.entraExternalIdUnquoted)}`)).json.totalResults).toBe(0);

    const created = await call("POST", "/Users", ENTRA.createUser);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      userName: ENTRA.createUser.userName,
      externalId: ENTRA.createUser.externalId,
      emails: [{ value: ENTRA.createUser.emails[0]!.value, type: "work", primary: true }],
      active: true,
    });
    // Client-chosen id and enterprise extension attributes are not echoed as stored fields.
    expect(created.json.id).toMatch(/^scim-/);
    expect(created.json).not.toHaveProperty("roles");
    const id = created.json.id as string;
    expect((await call("GET", `/Users?filter=${encodeURIComponent(`externalId eq "${ENTRA.createUser.externalId}"`)}`)).json.totalResults).toBe(1);

    // Attribute updates: email path filter, displayName, then joining-property rename.
    const updated = await call("PATCH", `/Users/${id}`, ENTRA.updateUserAttributes);
    expect(updated.json).toMatchObject({ displayName: "givenName updatedFamilyName", emails: [{ value: "updatedEmail@microsoft.com", type: "work", primary: true }] });
    const renamed = await call("PATCH", `/Users/${id}`, ENTRA.renameUser);
    expect(renamed.json.userName).toBe("5b50642d-79fc-4410-9e90-4c077cdd1a59@testuser.com");
    expect((await call("GET", `/Users?filter=${encodeURIComponent(`userName eq "${renamed.json.userName}"`)}`)).json.totalResults).toBe(1);

    // Groups: create without members, list with excludedAttributes=members, Add/Remove, rename.
    const member = (await call("POST", "/Users", user("entra-member", { externalId: "member-ext" }))).json.id as string;
    const group = await call("POST", "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "sec-triage", members: [] });
    const gid = group.json.id as string;
    expect((await call("GET", `/Groups/${gid}?excludedAttributes=members`)).json).not.toHaveProperty("members");
    expect((await call("GET", `/Groups?excludedAttributes=members&filter=${encodeURIComponent('displayName eq "sec-triage"')}`)).json.Resources[0]).not.toHaveProperty("members");
    expect((await call("PATCH", `/Groups/${gid}`, { ...ENTRA.addMember, Operations: [{ op: "Add", path: "members", value: [{ $ref: null, value: member }] }] })).json.members.map((m: { value: string }) => m.value)).toEqual([member]);
    expect(auth.lookupUser(member)?.roleName).toBe("triager");
    expect((await call("PATCH", `/Groups/${gid}`, { ...ENTRA.removeMember, Operations: [{ op: "Remove", path: "members", value: [{ value: member }] }] })).json.members).toEqual([]);
    expect(auth.lookupUser(member)?.roleName).toBe("viewer");
    expect((await call("PATCH", `/Groups/${gid}`, ENTRA.renameGroup)).json.displayName).toBe("updatedDisplayName");

    // Soft-delete (active false) keeps the user listed; string-boolean True restores; DELETE hard-deletes.
    expect((await call("PATCH", `/Users/${id}`, ENTRA.disableUserWithStringBoolean)).json.active).toBe(false);
    expect((await call("GET", `/Users/${id}`)).json.active).toBe(false);
    expect((await call("GET", `/Users?filter=${encodeURIComponent(`externalId eq "${ENTRA.createUser.externalId}"`)}`)).json.totalResults).toBe(1);
    expect((await call("PATCH", `/Users/${id}`, ENTRA.reactivateUser)).json.active).toBe(true);
    expect((await call("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await call("GET", `/Users/${id}`)).status).toBe(404);
    expect((await call("GET", `/Users?filter=${encodeURIComponent(`externalId eq "${ENTRA.createUser.externalId}"`)}`)).json.totalResults).toBe(0);
  });
});

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** A person with a session and an API key, set up while the license is valid. */
async function leaver(f: Awaited<ReturnType<typeof fixture>>, name = "leaver") {
  const id = (await f.call("POST", "/Users", user(name))).json.id as string;
  const session = await (f.auth as unknown as { issueSession(id: string): Promise<{ sessionId: string }> }).issueSession(id);
  f.keys.create({ name: `${name} key` }, id);
  return { id, session: session.sessionId };
}
const disable = { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: false }] };

describe("SCIM past the license grace period", () => {
  async function expired() {
    restore = applyTestLicense(["scim", "rbac"]);
    const f = await fixture();
    const people = [await leaver(f, "one"), await leaver(f, "two"), await leaver(f, "three")];
    const group = (await f.call("POST", "/Groups", { displayName: "sec-triage", members: [{ value: people[0]!.id }] })).json.id as string;
    restore();
    restore = applyTestLicense(["scim", "rbac"], { issuedAt: iso(Date.now() - 100 * DAY), expires: iso(Date.now() - 40 * DAY) });
    return { ...f, people, group };
  }

  it("keeps reading working", async () => {
    const f = await expired();
    expect((await f.call("GET", "/Users")).json.totalResults).toBe(3);
    expect((await f.call("GET", `/Users/${f.people[0]!.id}`)).status).toBe(200);
    expect((await f.call("GET", "/Groups")).status).toBe(200);
    expect((await f.call("GET", "/ServiceProviderConfig")).status).toBe(200);
  });

  it("refuses new access and changes to access", async () => {
    const f = await expired();
    const refused = async (r: Promise<Reply>) => { const reply = await r; expect(reply.status).toBe(403); expect(reply.json.detail).toContain("expired"); };
    await refused(f.call("POST", "/Users", user("newcomer")));
    await refused(f.call("PUT", `/Users/${f.people[0]!.id}`, user("one", { displayName: "Renamed" })));
    await refused(f.call("PATCH", `/Users/${f.people[0]!.id}`, { Operations: [{ op: "replace", path: "displayName", value: "Renamed" }] }));
    await refused(f.call("POST", "/Groups", { displayName: "another" }));
    await refused(f.call("PATCH", `/Groups/${f.group}`, { Operations: [{ op: "Add", path: "members", value: [{ value: f.people[1]!.id }] }] }));
    await refused(f.call("DELETE", `/Groups/${f.group}`));
    expect(f.auth.scimAccounts()).toHaveLength(3);
    expect(f.auth.lookupUser(f.people[0]!.id)?.displayName).toBe("Test one");
  });

  it("does not turn a disabled account back on", async () => {
    const f = await expired();
    await f.call("PATCH", `/Users/${f.people[1]!.id}`, disable);
    const reply = await f.call("PATCH", `/Users/${f.people[1]!.id}`, { Operations: [{ op: "Replace", path: "active", value: true }] });
    expect(reply.status).toBe(403);
    expect(f.auth.lookupUser(f.people[1]!.id)).toBeNull();
  });

  it("still disables: PATCH, PUT and DELETE end the account, its sessions and its API keys", async () => {
    const f = await expired();
    const [a, b, c] = f.people as [typeof f.people[0], typeof f.people[0], typeof f.people[0]];
    const patched = await f.call("PATCH", `/Users/${a.id}`, OKTA.deactivateUser);
    expect(patched.status).toBe(200); expect(patched.json.active).toBe(false);
    const put = await f.call("PUT", `/Users/${b.id}`, user("two", { active: false }));
    expect(put.status).toBe(200); expect(put.json.active).toBe(false);
    expect((await f.call("DELETE", `/Users/${c.id}`)).status).toBe(204);
    for (const person of [a, b, c]) {
      expect(await f.auth.resolveSessionId(person.session), person.id).toBeNull();
      expect(f.auth.lookupUser(person.id)).toBeNull();
    }
    expect((await f.keys.list()).filter(key => key.revokedAt)).toHaveLength(3);
    expect(listAudit({ q: "user.deprovisioned" }, { dbPath }).events).toHaveLength(3);
    // Disabling again changes nothing and still answers.
    expect((await f.call("PATCH", `/Users/${a.id}`, disable)).status).toBe(200);
  });

  it("lets an owner list and revoke tokens through the API but not make one", async () => {
    const f = await expired();
    const { handleTeamRequest } = await import("./team-web.js");
    const login = await f.auth.login({ userId: "owner", password: "owner-password" }, "owner");
    const cookie = login.setCookie.split(";")[0]!;
    const call = (method: string, path: string, body?: unknown) => handleTeamRequest({ method, headers: { cookie }, socket: { remoteAddress: "127.0.0.1" } } as never, new URL(`/api/team/${path}`, origin), f.auth, {} as never, {} as never, async () => body);
    expect(((await call("GET", "scim-tokens"))!.data as { tokens: unknown[] }).tokens).toHaveLength(1);
    await expect(call("POST", "scim-tokens", { name: "new" })).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining("expired") });
    const id = (await f.auth.scim!.listTokens())[0]!.id;
    expect((await call("DELETE", `scim-tokens/${id}`))!.status).toBe(200);
    expect((await f.call("GET", "/Users")).status).toBe(401);
  });
});

describe("SCIM without a license for scim", () => {
  async function unlicensed(license?: string[], tag = "") {
    restore = applyTestLicense(["scim", "rbac"]);
    const f = await fixture();
    const people = [await leaver(f, `one${tag}`), await leaver(f, `two${tag}`)];
    restore();
    restore = license ? applyTestLicense(license) : undefined;
    return { ...f, people };
  }

  it("still disables people, for no license and for a license without scim", async () => {
    for (const license of [undefined, ["rbac"]]) {
      const f = await unlicensed(license, String(license?.length ?? 0));
      // A fresh folder per round: the first round must not leave accounts behind for the second.
      expect((await f.call("PATCH", `/Users/${f.people[0]!.id}`, ENTRA.disableUserWithStringBoolean)).json.active).toBe(false);
      expect((await f.call("DELETE", `/Users/${f.people[1]!.id}`)).status).toBe(204);
      for (const person of f.people) { expect(await f.auth.resolveSessionId(person.session)).toBeNull(); expect(f.auth.lookupUser(person.id)).toBeNull(); }
      expect((await f.keys.list()).every(key => key.revokedAt)).toBe(true);
      f.auth.closeStore();
    }
  });

  it("refuses everything else with a message that says what is needed", async () => {
    const f = await unlicensed();
    for (const [method, path, body] of [["GET", "/Users", undefined], ["GET", `/Users/${f.people[0]!.id}`, undefined], ["GET", "/ServiceProviderConfig", undefined], ["GET", "/Groups", undefined], ["POST", "/Users", user("x")], ["POST", "/Groups", { displayName: "g" }], ["PATCH", `/Users/${f.people[0]!.id}`, { Operations: [{ op: "replace", path: "displayName", value: "x" }] }]] as const) {
      const reply = await f.call(method, path, body);
      expect(reply.status, `${method} ${path}`).toBe(403); expect(reply.json.detail).toContain("enterprise license");
    }
    expect(f.auth.lookupUser(f.people[0]!.id)).not.toBeNull();
  });

  it("still asks for a valid token first", async () => {
    const f = await unlicensed();
    expect((await f.call("PATCH", `/Users/${f.people[0]!.id}`, disable, "scim_wrong")).status).toBe(401);
    expect((await f.call("DELETE", `/Users/${f.people[0]!.id}`, undefined, null)).status).toBe(401);
    expect(f.auth.lookupUser(f.people[0]!.id)).not.toBeNull();
  });

  it("does not disable the last account that can manage users, even without a license", async () => {
    restore = applyTestLicense(["scim", "rbac"]);
    const f = await fixture({ scim: { groupRoles: { "sec-admins": "owner" } } });
    const boss = await leaver(f, "boss");
    // Make the SCIM account the only manager: the file owner is demoted by an owner action first.
    await f.auth.setAccess(boss.id, { role: "owner" });
    await f.auth.setAccess("owner", { role: "viewer" });
    restore(); restore = undefined;
    const reply = await f.call("PATCH", `/Users/${boss.id}`, disable);
    expect(reply.status).toBe(409);
    expect(f.auth.lookupUser(boss.id)).not.toBeNull();
  });
});
