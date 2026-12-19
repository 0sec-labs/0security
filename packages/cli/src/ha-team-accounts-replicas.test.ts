// Account and SCIM changes on one replica reach the other replica through the shared store.
import { randomBytes } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { handleScimRequest, SCIM_BASE } from "./web/scim-routes.js";
import { TeamAuth, hashTeamPassword } from "./web/team-auth.js";
import { handleTeamRequest } from "./web/team-web.js";

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
const PASSWORD = "correct horse battery";

interface Reply { status: number; json: any }

describe.skipIf(!POSTGRES_URL)("HA team accounts and SCIM across two replicas (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const servers: Server[] = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  /** One replica: its own TeamAuth on its own HA handle, served over HTTP for the team and SCIM routes. */
  async function replica(schema: string, config: object) {
    const handle = (await openHaSessionStore(env(), { schema }))!;
    const auth = new TeamAuth({ origin: "http://127.0.0.1", config: config as never, sessions: handle.store, state: handle.state, counters: handle.counters });
    await auth.attachStore(handle.teamUsers, handle.scim);
    let origin = "";
    const server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", origin);
        const readBody = async () => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer); const text = Buffer.concat(chunks).toString(); return text ? JSON.parse(text) : {}; };
        try {
          if (url.pathname.startsWith(SCIM_BASE)) {
            await handleScimRequest(req, res, url, { auth, revokeApiKeys: () => 0, clientIp: "127.0.0.1", baseUrl: origin });
            return;
          }
          const reply = await handleTeamRequest(req, url, auth, undefined, undefined as never, readBody);
          res.writeHead(reply?.status ?? 404, { "Content-Type": "application/json", ...(reply?.headers ?? {}) });
          res.end(JSON.stringify(reply?.data ?? null));
        } catch (error) {
          res.writeHead((error as { statusCode?: number }).statusCode ?? 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (error as Error).message }));
        }
      })();
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    origin = "http://127.0.0.1:" + port;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply & { cookie?: string }> => new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const q = request({ host: "127.0.0.1", port, path, method, headers: { ...(payload ? { "Content-Type": "application/json" } : {}), ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let json: unknown = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = text; }
          const setCookie = res.headers["set-cookie"]?.[0];
          resolve({ status: res.statusCode ?? 0, json, ...(setCookie ? { cookie: setCookie.split(";")[0] } : {}) });
        });
      });
      q.on("error", reject);
      q.end(payload);
    });
    const login = async (userId: string, password = PASSWORD) => {
      const reply = await call("POST", "/api/team/auth/login", { userId, password });
      return { status: reply.status, cookie: reply.cookie ?? "", role: reply.json?.user?.roleName as string | undefined };
    };
    return { handle, auth, call, login };
  }

  async function pair() {
    restores.push(applyTestLicense(["ha", "rbac", "scim"]));
    const schema = "t_" + randomBytes(6).toString("hex");
    schemas.push(schema);
    const hash = await hashTeamPassword(PASSWORD);
    const config = {
      workspace: { id: "team", name: "Team" },
      users: [
        { id: "ada", name: "Ada", role: "owner", passwordHash: hash },
        { id: "alex", name: "Alex", role: "viewer", passwordHash: hash },
      ],
      scim: { defaultRole: "viewer" },
    };
    return { a: await replica(schema, config), b: await replica(schema, config) };
  }

  const as = (cookie: string) => ({ Cookie: cookie });

  it("an account added on replica A can sign in on replica B and is listed there", async () => {
    const { a, b } = await pair();
    await a.auth.addMember({ id: "bo", name: "Bo", role: "editor", passwordHash: await hashTeamPassword("bo password 123") });
    const bo = await b.login("bo", "bo password 123");
    expect(bo.status).toBe(200);
    expect(bo.role).toBe("editor");
    const ownerB = await b.login("ada");
    await b.auth.resolveSessionId(ownerB.cookie.split("=")[1]);
    expect(b.auth.members().map(user => user.userId)).toContain("bo");
  });

  it("a role change on replica A is enforced on replica B at the next request, in both directions", async () => {
    const { a, b } = await pair();
    const alex = await b.login("alex");
    expect(alex.role).toBe("viewer");
    const owner = await a.login("ada");
    expect((await a.call("PATCH", "/api/team/users/alex", { role: "editor" }, as(owner.cookie))).status).toBe(200);
    expect((await b.call("GET", "/api/team/session", undefined, as(alex.cookie))).json.user?.roleName).toBe("editor");
    expect((await a.call("PATCH", "/api/team/users/alex", { role: "viewer" }, as(owner.cookie))).status).toBe(200);
    expect((await b.call("GET", "/api/team/session", undefined, as(alex.cookie))).json.user?.roleName).toBe("viewer");
    // An admin on B changing a user that B has not seen change since start reads the current row.
    const ownerB = await b.login("ada");
    expect((await a.call("PATCH", "/api/team/users/alex", { role: "editor" }, as(owner.cookie))).status).toBe(200);
    const again = await b.call("PATCH", "/api/team/users/alex", { scope: null }, as(ownerB.cookie));
    expect(again.status).toBe(200);
    expect(again.json.user.role).toBe("editor");
  });

  it("SCIM tokens made or revoked on replica A work or fail on replica B", async () => {
    const { a, b } = await pair();
    const owner = await a.login("ada");
    const made = await a.call("POST", "/api/team/scim-tokens", { name: "idp" }, as(owner.cookie));
    expect(made.status).toBe(201);
    const bearer = { Authorization: "Bearer " + made.json.token };
    expect((await b.call("GET", SCIM_BASE + "/Users", undefined, bearer)).status).toBe(200);
    const ownerB = await b.login("ada");
    const listed = await b.call("GET", "/api/team/scim-tokens", undefined, as(ownerB.cookie));
    expect(listed.json.tokens.map((token: { name: string }) => token.name)).toContain("idp");
    expect((await a.call("DELETE", "/api/team/scim-tokens/" + made.json.record.id, undefined, as(owner.cookie))).status).toBe(200);
    expect((await b.call("GET", SCIM_BASE + "/Users", undefined, bearer)).status).toBe(401);
  });

  it("SCIM users provisioned, disabled or deleted on replica A are seen on replica B, and B's session stops", async () => {
    const { a, b } = await pair();
    const token = (await a.handle.scim.createToken("idp")).token;
    const bearer = { Authorization: "Bearer " + token };
    const created = await a.call("POST", SCIM_BASE + "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "carol", active: true }, bearer);
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect((await b.call("GET", SCIM_BASE + "/Users/" + id, undefined, bearer)).status).toBe(200);
    expect((await b.call("GET", SCIM_BASE + "/Users", undefined, bearer)).json.totalResults).toBe(1);
    // Give carol a session by writing it to the shared session store, then disable her on A.
    await a.handle.store.create({ id: "carol-session", userId: id, expiresAt: Date.now() + 600_000 }, Date.now());
    expect((await b.auth.resolveSessionId("carol-session"))?.userId).toBe(id);
    const off = await a.call("PATCH", SCIM_BASE + "/Users/" + id, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: false }] }, bearer);
    expect(off.status).toBe(200);
    expect(await b.auth.resolveSessionId("carol-session")).toBeNull();
    expect((await b.call("GET", SCIM_BASE + "/Users/" + id, undefined, bearer)).json.active).toBe(false);
    // B can update the disabled user it did not disable itself.
    expect((await b.call("PATCH", SCIM_BASE + "/Users/" + id, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: true }] }, bearer)).status).toBe(200);
    expect((await a.call("DELETE", SCIM_BASE + "/Users/" + id, undefined, bearer)).status).toBe(204);
    expect((await b.call("GET", SCIM_BASE + "/Users/" + id, undefined, bearer)).status).toBe(404);
  });

  it("SCIM groups saved on replica A are seen on replica B and change team membership there", async () => {
    const { a, b } = await pair();
    const token = (await a.handle.scim.createToken("idp")).token;
    const bearer = { Authorization: "Bearer " + token };
    const created = await a.call("POST", SCIM_BASE + "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "dana", active: true }, bearer);
    const group = await a.call("POST", SCIM_BASE + "/Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "sec-dana", members: [{ value: created.json.id }] }, bearer);
    expect(group.status).toBe(201);
    const seen = await b.call("GET", SCIM_BASE + "/Groups/" + group.json.id, undefined, bearer);
    expect(seen.status).toBe(200);
    expect(seen.json.members.map((member: { value: string }) => member.value)).toEqual([created.json.id]);
  });

  it("concurrent inserts of the same account id on both replicas keep one row and report one conflict", async () => {
    const { a, b } = await pair();
    const row = { name: "Eve", role: "viewer", passwordHash: null, oidcSub: null, source: "local" as const };
    const results = await Promise.allSettled([
      a.handle.teamUsers.insert({ id: "eve", ...row }),
      b.handle.teamUsers.insert({ id: "eve", ...row }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ name: "TeamUserConflictError", field: "id" });
    expect(await a.handle.teamUsers.count()).toBe(3);
  });

  it("concurrent updates of different fields on one account keep both changes", async () => {
    const { a, b } = await pair();
    await a.handle.teamUsers.insert({ id: "fay", name: "Fay", role: "viewer", passwordHash: null, oidcSub: null, source: "scim" });
    await Promise.all([
      a.handle.teamUsers.updateAccess("fay", { role: "editor" }),
      b.handle.teamUsers.updateProfile("fay", { active: false }),
    ]);
    expect(await b.handle.teamUsers.get("fay")).toMatchObject({ role: "editor", active: false });
    await Promise.all([
      a.handle.teamUsers.updateProfile("fay", { name: "Fay F" }),
      b.handle.teamUsers.updateProfile("fay", { deleted: true }),
    ]);
    expect(await a.handle.teamUsers.get("fay")).toMatchObject({ name: "Fay F", deleted: true, active: false, role: "editor" });
  });
});
