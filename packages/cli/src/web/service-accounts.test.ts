import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const audited = vi.hoisted(() => [] as { actor: string; action: string; subject?: string; outcome?: string; detail?: Record<string, unknown> }[]);
vi.mock("./audit.js", () => ({ audit: (event: (typeof audited)[number]) => { audited.push(event); } }));

import { resolveRoles } from "../enterprise-bridge.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { RedteamJobs, type JobProcess, type JobSpawner } from "./redteam-jobs.js";
import { handleRedteamRequest } from "./redteam-routes.js";
import { handleServiceAccountAdminRequest, handleServiceAccountApiRequest, serviceAccountRoute } from "./service-account-routes.js";
import { ServiceAccountError, ServiceAccountStore, type ServiceAccountPolicy } from "./service-accounts.js";
import type { TeamIdentity } from "./team-auth.js";

const dirs: string[] = [];
const temp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(dir); return dir; };
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { audited.length = 0; });

const roles = resolveRoles({ ci: { permissions: ["workspace.read", "redteam.run"] }, ops: { permissions: ["settings.write"] } });
const policy: ServiceAccountPolicy = { role: name => roles.get(name), teamNames: () => ["payments", "search"] };
const url = (path: string) => new URL(path, "http://x");
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

function store(now = () => Date.parse("2026-12-10T12:00:00Z"), stateDir = temp("sa-")) {
  return new ServiceAccountStore({ workspaceId: "ws-1", stateDir, now });
}

describe("service account store", () => {
  it("creates a scanner account whose key authenticates, and never stores or lists the secret", () => {
    const accounts = store();
    const created = accounts.create({ name: "github-ci" }, "owner-1", policy);
    expect(created.token).toMatch(/^0_sa_[A-Za-z0-9_-]{43}$/);
    expect(created.account).toMatchObject({ name: "github-ci", role: "scanner", teams: null, createdBy: "owner-1", revokedAt: null });
    expect(created.account.keys[0]!.expiresAt).toBe("2027-03-10T12:00:00.000Z");
    expect(JSON.stringify(accounts.list())).not.toContain("tokenHash");
    const principal = accounts.authenticate(bearer(created.token), url("/api/redteam/jobs"), policy)!;
    expect(principal.account.id).toBe(created.account.id);
    expect(principal.keyId).toBe(created.keyId);
    expect(principal.permissions).toEqual(roles.get("scanner")!.permissions);
    expect(accounts.list()[0]!.keys[0]!.lastUsedAt).toBe("2026-12-10T12:00:00.000Z");
  });

  it("ignores other credentials and refuses unknown, malformed and query-string keys", () => {
    const accounts = store();
    expect(accounts.authenticate({ headers: {} }, url("/x"), policy)).toBeNull();
    expect(accounts.authenticate(bearer("0_find_abc"), url("/x"), policy)).toBeNull();
    expect(() => accounts.authenticate(bearer("0_sa_short"), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(() => accounts.authenticate(bearer(`0_sa_${"a".repeat(43)}`), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(() => accounts.authenticate(bearer(`0_sa_${"a".repeat(43)}`), url("/x?token=1"), policy)).toThrow("Authorization header");
  });

  it("refuses roles with an administrator permission, unknown roles and unknown teams", () => {
    const accounts = store();
    expect(() => accounts.create({ name: "a", role: "owner" }, "o", policy)).toThrow("settings.write");
    expect(() => accounts.create({ name: "a", role: "ops" }, "o", policy)).toThrow("settings.write");
    expect(() => accounts.create({ name: "a", role: "nope" }, "o", policy)).toThrow("Unknown role");
    expect(() => accounts.create({ name: "a", teams: ["billing"] }, "o", policy)).toThrow('No team "billing"');
    expect(() => accounts.create({ name: "a", createdBy: "x" }, "o", policy)).toThrow(ServiceAccountError);
    accounts.create({ name: "a", role: "ci", teams: ["payments", "payments"] }, "o", policy);
    expect(accounts.list()[0]).toMatchObject({ role: "ci", teams: ["payments"] });
    expect(() => accounts.create({ name: "a" }, "o", policy)).toThrow("already exists");
  });

  it("stops a key whose role later gains an administrator permission", () => {
    const accounts = store();
    const { token } = accounts.create({ name: "a", role: "ci" }, "o", policy);
    const widened = resolveRoles({ ci: { permissions: ["users.manage"] } });
    expect(() => accounts.authenticate(bearer(token), url("/x"), { role: name => widened.get(name) })).toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  it("expires keys and makes revocation take effect on the next request", () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const dir = temp("sa-");
    const accounts = store(() => now, dir);
    const short = accounts.create({ name: "short", expiresAt: "2026-12-11T00:00:00Z" }, "o", policy);
    const never = accounts.create({ name: "never", expiresAt: null }, "o", policy);
    expect(() => accounts.create({ name: "past", expiresAt: "2026-12-01T00:00:00Z" }, "o", policy)).toThrow("future");
    now = Date.parse("2026-12-11T00:00:01Z");
    expect(() => accounts.authenticate(bearer(short.token), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(accounts.authenticate(bearer(never.token), url("/x"), policy)).not.toBeNull();
    // A second store on the same folder (the CLI) revokes; the server's store sees it at once.
    const cli = store(() => now, dir);
    cli.revoke(never.account.id);
    expect(() => accounts.authenticate(bearer(never.token), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(() => accounts.rotate(never.account.id)).toThrow("revoked");
  });

  it("rotates keys at once or after a grace period, and revokes single keys", () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const accounts = store(() => now);
    const first = accounts.create({ name: "ci" }, "o", policy);
    const second = accounts.rotate(first.account.id);
    expect(() => accounts.authenticate(bearer(first.token), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(accounts.authenticate(bearer(second.token), url("/x"), policy)!.keyId).toBe(second.keyId);
    const third = accounts.rotate(first.account.id, { graceHours: 2, expiresAt: null });
    expect(accounts.authenticate(bearer(second.token), url("/x"), policy)).not.toBeNull();
    expect(third.account.keys.at(-1)!.expiresAt).toBeNull();
    now += 2 * 3_600_000 + 1;
    expect(() => accounts.authenticate(bearer(second.token), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
    expect(accounts.authenticate(bearer(third.token), url("/x"), policy)).not.toBeNull();
    expect(() => accounts.rotate(first.account.id, { graceHours: 1000 })).toThrow("grace");
    for (let i = 0; i < 12; i++) accounts.rotate(first.account.id);
    expect(accounts.list()[0]!.keys.length).toBeLessThanOrEqual(10);
    const last = accounts.rotate(first.account.id);
    accounts.revokeKey(first.account.id, last.keyId);
    expect(() => accounts.authenticate(bearer(last.token), url("/x"), policy)).toThrow(expect.objectContaining({ statusCode: 401 }));
  });

  it("waits for a live writer's lock file and recovers one left by a dead process", () => {
    const dir = temp("sa-");
    const accounts = new ServiceAccountStore({ workspaceId: "ws-1", stateDir: dir });
    accounts.create({ name: "ci" }, "o", policy);
    const lock = join(dir, readdirSync(dir)[0]! + ".lock");
    writeFileSync(lock, String(process.ppid));
    expect(() => accounts.create({ name: "ci-2" }, "o", policy)).toThrow("busy");
    writeFileSync(lock, String(2 ** 22 + 12345));
    accounts.create({ name: "ci-2" }, "o", policy);
    expect(accounts.list()).toHaveLength(2);
  });

  it("keeps the state file private and refuses a file of another workspace", () => {
    const dir = temp("sa-");
    const accounts = new ServiceAccountStore({ workspaceId: "ws-1", stateDir: dir });
    accounts.create({ name: "ci" }, "o", policy);
    const [file] = readdirSync(dir);
    const state = JSON.parse(readFileSync(join(dir, file!), "utf8"));
    expect(JSON.stringify(state)).not.toMatch(/0_sa_/);
    state.workspaceId = "other"; writeFileSync(join(dir, file!), JSON.stringify(state));
    expect(() => accounts.list()).toThrow("Invalid service account storage");
  });
});

class FakeProcess implements JobProcess {
  stdout = new PassThrough(); stderr = new PassThrough();
  private readonly events = new EventEmitter();
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void) { this.events.once("close", listener); }
  onError(listener: (error: Error) => void) { this.events.once("error", listener); }
  kill() { this.events.emit("close", null, "SIGTERM"); }
}

describe("service account requests", () => {
  const started: string[][] = [];
  const spawn: JobSpawner = (_command, args) => { started.push([...args]); return new FakeProcess(); };

  async function serve(accounts: ServiceAccountStore, root: string, licensed = true): Promise<{ base: string; close(): Promise<void> }> {
    const jobs = new RedteamJobs({ spawn });
    const server: Server = createServer((req, res) => {
      void (async () => {
        const requestUrl = new URL(req.url ?? "/", "http://x");
        try {
          if (await handleServiceAccountApiRequest(req, res, requestUrl, { store: accounts, policy, licensed: () => licensed, dispatch: principal => handleRedteamRequest(req, res, requestUrl, { root, jobs, teams: () => principal.account.teams } as Parameters<typeof handleRedteamRequest>[3]) })) return;
          json(res, 418, { error: "fell through to the browser routes" });
        } catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
      })();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
  }
  function project(): string {
    const root = temp("sa-project-");
    writeFileSync(join(root, "redteam.yaml"), "version: 1\ntargets: []\n");
    mkdirSync(join(root, "billing"));
    writeFileSync(join(root, "billing", "redteam.yaml"), "version: 1\nteam: search\ntargets: []\n");
    return root;
  }

  it("lets a scanner key start a red-team job but not reach admin routes, audits every use, and stops at revocation", async () => {
    const accounts = store(Date.now);
    const { account, token } = accounts.create({ name: "github-ci" }, "owner-1", policy);
    const server = await serve(accounts, project());
    const call = (method: string, path: string, body?: unknown) => fetch(server.base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    try {
      const startedJob = await call("POST", "/api/redteam/jobs", { kind: "run" });
      expect(startedJob.status).toBe(202);
      expect(started.at(-1)).toContain("run");
      expect((await call("GET", "/api/redteam/jobs")).status).toBe(200);
      for (const [method, path] of [["PATCH", "/api/console/settings"], ["POST", "/api/findings-access"], ["GET", "/api/team/users"], ["POST", "/api/redteam/setup"], ["DELETE", "/api/redteam/model-scans/x"], ["GET", "/api/console/audit-log"]]) {
        const refused = await call(method!, path!, method === "GET" ? undefined : {});
        expect(refused.status, `${method} ${path}`).toBe(403);
      }
      expect(audited.filter(event => event.action === "service-account.use").map(event => event.subject)).toEqual(["/api/redteam/jobs", "/api/redteam/jobs"]);
      expect(audited.find(event => event.action === "access.service_account_route")).toMatchObject({ actor: `service account github-ci (${account.id})`, outcome: "denied", detail: expect.objectContaining({ route: "/api/console/settings", method: "PATCH", role: "scanner" }) });
      accounts.revoke(account.id);
      expect((await call("GET", "/api/redteam/jobs")).status).toBe(401);
      expect(audited.at(-1)).toMatchObject({ action: "access.service_account_key", outcome: "denied" });
      // Without a service-account key nothing is answered here.
      expect((await fetch(server.base + "/api/redteam/jobs")).status).toBe(418);
    } finally { await server.close(); }
  });

  it("refuses a role without the route's permission, and every request without the license", async () => {
    const accounts = store(Date.now);
    const reader = accounts.create({ name: "reader", role: "viewer" }, "o", policy);
    const server = await serve(accounts, project());
    try {
      const refused = await fetch(server.base + "/api/redteam/jobs", { method: "POST", headers: { authorization: `Bearer ${reader.token}` }, body: JSON.stringify({ kind: "run" }) });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toContain("redteam.run");
      expect((await fetch(server.base + "/api/redteam/runs", { headers: { authorization: `Bearer ${reader.token}` } })).status).toBe(200);
    } finally { await server.close(); }
    const unlicensed = await serve(accounts, project(), false);
    try {
      const refused = await fetch(unlicensed.base + "/api/redteam/runs", { headers: { authorization: `Bearer ${reader.token}` } });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe("license_required");
    } finally { await unlicensed.close(); }
  });

  it("uploads a run inside the account's team scope and keeps other teams' configs hidden", async () => {
    const accounts = store(Date.now);
    const scoped = accounts.create({ name: "payments-ci", teams: ["payments"] }, "o", policy);
    const root = project();
    const server = await serve(accounts, root);
    const upload = (body: unknown) => fetch(server.base + "/api/redteam/runs", { method: "POST", headers: { authorization: `Bearer ${scoped.token}` }, body: JSON.stringify(body) });
    try {
      const fixture = JSON.parse(readFileSync(new URL("./__fixtures__/redteam-runs/20261101T100000Z-aaaaaaaa.json", import.meta.url), "utf8")) as { results: { results: { input: string }[] } };
      const results = fixture.results;
      results.results[0]!.input = "token=sk-abcdefghijklmnop leaked 0_sa_" + "b".repeat(43);
      const stored = await upload({ kind: "attack", results });
      expect(stored.status).toBe(201);
      const { id } = (await stored.json()) as { id: string };
      const file = readFileSync(join(root, ".redteam", "runs", `${id}.json`), "utf8");
      expect(file).not.toContain("sk-abcdefghijklmnop");
      expect(file).not.toContain("0_sa_b");
      expect((await upload({ kind: "attack", results, config: "billing/redteam.yaml" })).status).toBe(404);
      expect((await upload({ kind: "attack", results, config: "missing/redteam.yaml", team: "search" })).status).toBe(403);
      expect((await upload({ kind: "nope", results })).status).toBe(400);
      expect((await upload({ kind: "attack", results: [1] })).status).toBe(400);
      expect((await upload({ kind: "eval", results })).status).toBe(422);
      expect((await upload({ kind: "attack", results, extra: 1 })).status).toBe(400);
      const listed = (await (await fetch(server.base + "/api/redteam/runs", { headers: { authorization: `Bearer ${scoped.token}` } })).json()) as { runs: { id: string }[] };
      expect(listed.runs.map(run => run.id)).toEqual([id]);
    } finally { await server.close(); }
  });

  it("lists only the CI routes", () => {
    expect(serviceAccountRoute("POST", "/api/redteam/jobs")).toBe(true);
    expect(serviceAccountRoute("POST", "/api/redteam/jobs/x/cancel")).toBe(true);
    expect(serviceAccountRoute("GET", "/api/redteam/jobs/x/events")).toBe(true);
    expect(serviceAccountRoute("POST", "/api/redteam/setup")).toBe(false);
    expect(serviceAccountRoute("POST", "/api/redteam/reviews/x")).toBe(false);
    expect(serviceAccountRoute("GET", "/api/findings")).toBe(false);
  });
});

describe("service account management", () => {
  const identity = (permissions: string[]): TeamIdentity => ({ workspaceId: "ws-1", userId: "u1", displayName: "Ada", role: "owner", roleName: "owner", permissions: permissions as TeamIdentity["permissions"], scope: null });
  const request = (method: string) => ({ method, headers: {} }) as Parameters<typeof handleServiceAccountAdminRequest>[0];

  it("needs users.manage and the license, and audits create, rotate and revoke", async () => {
    const accounts = store(Date.now);
    const deps = { store: accounts, policy, licensed: () => true };
    expect(await handleServiceAccountAdminRequest(request("GET"), url("/api/team/users"), identity([]), deps, async () => ({}))).toBeUndefined();
    await expect(handleServiceAccountAdminRequest(request("GET"), url("/api/team/service-accounts"), null, deps, async () => ({}))).rejects.toMatchObject({ statusCode: 401 });
    await expect(handleServiceAccountAdminRequest(request("GET"), url("/api/team/service-accounts"), identity(["settings.write"]), deps, async () => ({}))).rejects.toMatchObject({ statusCode: 403 });
    await expect(handleServiceAccountAdminRequest(request("GET"), url("/api/team/service-accounts"), identity(["users.manage"]), { ...deps, licensed: () => false }, async () => ({}))).rejects.toThrow("rbac");
    const admin = identity(["users.manage"]);
    const created = await handleServiceAccountAdminRequest(request("POST"), url("/api/team/service-accounts"), admin, deps, async () => ({ name: "ci" }));
    expect(created!.status).toBe(201);
    const { account } = created!.data as { account: { id: string } };
    expect(accounts.list()[0]!.createdBy).toBe("u1");
    expect((await handleServiceAccountAdminRequest(request("POST"), url(`/api/team/service-accounts/${account.id}/rotate`), admin, deps, async () => ({})))!.status).toBe(201);
    expect((await handleServiceAccountAdminRequest(request("DELETE"), url(`/api/team/service-accounts/${account.id}`), admin, deps, async () => ({})))!.status).toBe(200);
    expect(audited.map(event => event.action)).toEqual(["service-account.create", "service-account.rotate", "service-account.revoke"]);
    expect(JSON.stringify(audited)).not.toContain("0_sa_");
  });
});
