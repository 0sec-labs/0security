import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { FindingsAccessTokenStore, findingsReadPath, handleFindingsAccessTokenRequest } from "./findings-access-tokens.js";
import { TeamAuth, hashTeamPassword } from "./team-auth.js";
let directory: string, store: FindingsAccessTokenStore, now: number, hash: string;
const request = (method: string, token?: string, cookie?: string) => ({ method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(cookie ? { cookie } : {}) } }) as IncomingMessage;
const url = (path = "/api/v1/findings") => new URL(path, "http://127.0.0.1:48123");
beforeAll(async () => { hash = await hashTeamPassword("test-only-password"); });
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "0-findings-tokens-")); now = 1800000000000; store = new FindingsAccessTokenStore({ workspaceId: "workspace-a", stateDir: directory, now: () => now }); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("reveals random credentials only at creation and persists only private hashes", async () => {
  const created = await store.create({ name: "Reporting integration" }, "owner");
  expect(created.token).toMatch(/^0_find_[A-Za-z0-9_-]{43}$/);
  expect(created.credential.scopes).toEqual(["read:findings"]);
  const path = join(directory, readdirSync(directory)[0]!);
  const persisted = readFileSync(path, "utf8");
  expect(persisted).not.toContain(created.token);
  expect(JSON.parse(persisted).tokens[0].tokenHash).toMatch(/^[a-f0-9]{64}$/);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(await store.list()).toEqual([created.credential]);
  expect(JSON.stringify(await store.list())).not.toContain("tokenHash");
  expect(JSON.stringify(await store.list())).not.toContain(created.token);
  const reopened = new FindingsAccessTokenStore({ workspaceId: "workspace-a", stateDir: directory, now: () => now });
  expect((await reopened.authenticate(request("GET", created.token), url()))?.id).toBe(created.credential.id);
});
it("limits valid credentials to findings reads, never admin, execution, browser or mutation APIs", async () => {
  const { token } = await store.create({ name: "Read only" }, "owner");
  for (const path of ["/api/v1/findings", "/api/v1/findings/finding-a", "/api/v1/findings/export?id=a"]) {
    expect((await store.authenticate(request("GET", token), url(path)))?.scopes).toEqual(["read:findings"]);
    expect((await store.authenticate(request("HEAD", token), url(path)))?.scopes).toEqual(["read:findings"]);
  }
  for (const path of ["/api/control/launch-run", "/api/console/credentials", "/api/dashboard", "/api/team/session", "/api/findings-access", "/api/findings/export", "/api/v1/findings/a/evidence", "/api/engagements"]) await expect(store.authenticate(request("GET", token), url(path)), path).rejects.toThrow("read-only findings");
  for (const method of ["POST", "PATCH", "DELETE", "PUT", "OPTIONS"]) await expect(store.authenticate(request(method, token), url())).rejects.toThrow("read-only findings");
  expect(findingsReadPath("GET", "/api/v1/findings/%2e%2e")).toBe(false);
  await expect(store.create({ name: "Escalation", scopes: ["admin"] }, "owner")).rejects.toThrow();
  await expect(store.create({ name: "Spoof", createdBy: "someone" }, "owner")).rejects.toThrow();
});
it("revokes and expires immediately, isolates workspaces and ignores unrelated credential transports", async () => {
  const first = await store.create({ name: "Short", expiresAt: new Date(now + 1000).toISOString() }, "owner");
  await expect(new FindingsAccessTokenStore({ workspaceId: "workspace-b", stateDir: directory }).authenticate(request("GET", first.token), url())).rejects.toThrow("Invalid or expired");
  expect(await store.authenticate(request("GET"), url("?token=" + first.token))).toBeNull();
  expect(await store.authenticate(request("GET", "admin-engine-token"), url())).toBeNull();
  await expect(store.authenticate(request("GET", first.token), url("?access_token=" + first.token))).rejects.toThrow("Authorization header");
  now += 1001;
  await expect(store.authenticate(request("GET", first.token), url())).rejects.toThrow("Invalid or expired");
  const next = await store.create({ name: "Revoked", expiresAt: null }, "owner");
  expect((await store.revoke(next.credential.id)).revokedAt).not.toBeNull();
  await expect(store.authenticate(request("GET", next.token), url())).rejects.toThrow("Invalid or expired");
  await expect(store.create({ name: "Past", expiresAt: new Date(now - 1).toISOString() }, "owner")).rejects.toThrow("future");
});
it("fails closed on concurrent writers and corrupt workspace storage rather than resurrecting revoked grants", async () => {
  const created = await store.create({ name: "Lock test" }, "owner");
  const path = join(directory, readdirSync(directory)[0]!);
  writeFileSync(path + ".lock", String(process.pid));
  await expect(store.revoke(created.credential.id)).rejects.toThrow("busy");
  writeFileSync(path + ".lock", String(2 ** 22 + 12345)); // left by a process that no longer exists
  await store.revoke(created.credential.id);
  const state = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...state, workspaceId: "different" }));
  await expect(store.authenticate(request("GET", created.token), url())).rejects.toThrow("Invalid API access storage");
});
it("allows token management only through verified workspace owners in team mode", async () => {
  const auth = new TeamAuth({ origin: "http://127.0.0.1:48123", config: { workspace: { id: "workspace-a", name: "Workspace" }, users: [
    { id: "owner", name: "Owner", role: "owner", passwordHash: hash }, { id: "editor", name: "Editor", role: "editor", passwordHash: hash },
  ] } });
  const owner = (await auth.login({ userId: "owner", password: "test-only-password" })).setCookie.split(";")[0]!;
  const editor = (await auth.login({ userId: "editor", password: "test-only-password" })).setCookie.split(";")[0]!;
  await expect(handleFindingsAccessTokenRequest(request("POST"), url("/api/findings-access"), auth, store, async () => ({ name: "No auth" }))).rejects.toThrow("Sign in");
  await expect(handleFindingsAccessTokenRequest(request("POST", undefined, editor), url("/api/findings-access"), auth, store, async () => ({ name: "No owner" }))).rejects.toThrow("owners");
  const result = await handleFindingsAccessTokenRequest(request("POST", undefined, owner), url("/api/findings-access"), auth, store, async () => ({ name: "Approved" }));
  expect(result?.data).toMatchObject({ credential: { createdBy: "owner", workspaceId: "workspace-a" }, token: expect.stringMatching(/^0_find_/) });
  const foreign = new FindingsAccessTokenStore({ workspaceId: "workspace-other", stateDir: directory });
  await expect(handleFindingsAccessTokenRequest(request("GET", undefined, owner), url("/api/findings-access"), auth, foreign, async () => undefined)).rejects.toThrow("owners");
});
