// OIDC pending sign-ins, SAML tickets, login counters and SCIM failure counters on memory and on Postgres.
// On Postgres two objects stand for two replicas. Memory stores are per process, so each object gets its own.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryAuthStateStore, MemoryCounterStore, type AuthStateStore, type CounterStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { TeamAuth, hashTeamPassword, type TeamConfig } from "./web/team-auth.js";
import { ServerModeGuard } from "./web/server-mode.js";
import { FailureThrottle } from "./web/scim-routes.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

const origin = "http://127.0.0.1:48123";
let passwordHash: string;
beforeAll(async () => { passwordHash = await hashTeamPassword("correct horse battery"); });

interface Shared { state(): Promise<AuthStateStore>; counters(): Promise<CounterStore>; done(): Promise<void> }
const memory = (): Shared => ({ state: async () => new MemoryAuthStateStore(), counters: async () => new MemoryCounterStore(), done: async () => undefined });

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
function postgres(): Shared {
  const schema = "t_" + randomBytes(6).toString("hex");
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  let restore: (() => void) | undefined;
  const handles: Array<NonNullable<Awaited<ReturnType<typeof openHaSessionStore>>>> = [];
  const open = async () => { restore ??= applyTestLicense(["ha"]); const h = (await openHaSessionStore(env(), { schema }))!; handles.push(h); return h; };
  return {
    state: async () => (await open()).state,
    counters: async () => (await open()).counters,
    done: async () => { for (const h of handles.splice(0)) await h.store.close(); await dropTestSchema(env(), schema); restore?.(); },
  };
}

async function provider() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "k", alg: "RS256", use: "sig" };
  let issuer = ""; let nonce = ""; let server: Server;
  server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/.well-known/openid-configuration") return res.end(JSON.stringify({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys" }));
    if (req.url === "/keys") return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url === "/token") {
      for await (const part of req) void part;
      return res.end(JSON.stringify({ id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(issuer).setAudience("client").setSubject("boss-sub").setIssuedAt().setExpirationTime("5m").sign(privateKey) }));
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  issuer = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return { issuer, nonce: (value: string) => { nonce = value; }, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

const ctx = { authority: "0.example.com", https: false, clientIp: "198.51.100.7", viaTrustedProxy: false };
function fakeRes() {
  const state = { status: 0, headers: {} as Record<string, unknown> };
  const res = {
    statusCode: 0, headersSent: false,
    setHeader(name: string, value: unknown) { state.headers[name.toLowerCase()] = value; },
    getHeader(name: string) { return state.headers[name.toLowerCase()]; },
    writeHead(status: number, headers?: Record<string, unknown>) { state.status = status; for (const [k, v] of Object.entries(headers ?? {})) state.headers[k.toLowerCase()] = v; return res; },
    end() { state.status ||= res.statusCode; },
  };
  return { res, state };
}

for (const name of ["memory", ...(POSTGRES_URL ? ["Postgres"] : [])]) {
  const shared = name === "Postgres";
  describe("sign-in state and counters on " + name, () => {
    const cleanups: Array<() => Promise<void>> = [];
    afterAll(async () => { for (const c of cleanups.splice(0)) await c(); });
    const fresh = () => { const s = name === "memory" ? memory() : postgres(); cleanups.push(s.done); return s; };
    const teamConfig = (extra: Partial<TeamConfig> = {}): TeamConfig => ({ workspace: { id: "team", name: "Team" }, users: [{ id: "alex", name: "Alex", role: "viewer", passwordHash }], ...extra });

    it("finishes an OIDC sign-in on the replica that did not start it, and only once", async () => {
      const s = fresh();
      const mock = await provider();
      cleanups.push(mock.close);
      const oidc = { issuer: mock.issuer, clientId: "client", redirectUri: origin + "/api/team/auth/callback" };
      const cfg = teamConfig({ users: [{ id: "boss", name: "Boss", role: "owner", oidcSub: "boss-sub" }], oidc });
      const a = new TeamAuth({ origin, config: cfg, state: await s.state() });
      const b = new TeamAuth({ origin, config: cfg, state: await s.state() });
      const begin = async () => { const started = await a.beginSSO(); const url = new URL(started.url); mock.nonce(url.searchParams.get("nonce")!); return { params: new URLSearchParams({ state: url.searchParams.get("state")!, code: "c" }), req: { headers: { cookie: started.setCookie.split(";")[0]! } } }; };

      const first = await begin();
      if (shared) expect((await b.callback(first.params, first.req)).user.userId).toBe("boss");
      else await expect(b.callback(first.params, first.req)).rejects.toMatchObject({ statusCode: 401 });

      const second = await begin();
      const finishOn = shared ? b : a;
      expect((await finishOn.callback(second.params, second.req)).user.userId).toBe("boss");
      await expect(a.callback(second.params, second.req)).rejects.toMatchObject({ statusCode: 401 });
    });

    it("counts failed team sign-ins across replicas", async () => {
      const s = fresh();
      const a = new TeamAuth({ origin, config: teamConfig(), counters: await s.counters() });
      const b = new TeamAuth({ origin, config: teamConfig(), counters: await s.counters() });
      for (let i = 0; i < 5; i++) await expect(a.login({ userId: "alex", password: "wrong" }, "client-1")).rejects.toMatchObject({ statusCode: 401 });
      for (let i = 0; i < 5; i++) await expect((shared ? b : a).login({ userId: "alex", password: "wrong" }, "client-1")).rejects.toMatchObject({ statusCode: 401 });
      await expect(a.login({ userId: "alex", password: "correct horse battery" }, "client-1")).rejects.toMatchObject({ statusCode: 429 });
      expect((await b.login({ userId: "alex", password: "correct horse battery" }, "client-2")).user.userId).toBe("alex");
    });

    it("admits at most ten team sign-in attempts per window when they arrive in parallel on two replicas", async () => {
      const s = fresh();
      const a = new TeamAuth({ origin, config: teamConfig(), counters: await s.counters() });
      const b = shared ? new TeamAuth({ origin, config: teamConfig(), counters: await s.counters() }) : a;
      const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => (i % 2 ? b : a).login({ userId: "alex", password: "wrong" }, "client-3")));
      const statuses = results.map(result => result.status === "rejected" ? (result.reason as { statusCode?: number }).statusCode : 200);
      expect(statuses.filter(status => status === 401)).toHaveLength(10);
      expect(statuses.filter(status => status === 429)).toHaveLength(20);
    });

    it("locks out access-token guessing across replicas", async () => {
      const s = fresh();
      const guard = async () => new ServerModeGuard({ allowedHosts: ["0.example.com"], trustedProxies: [], accessToken: "right-token-0123456789abcdef", counters: await s.counters() });
      const a = await guard(); const b = await guard();
      const attempt = async (g: ServerModeGuard, token: string) => {
        const { res, state } = fakeRes();
        await g.handleAccessRoute({ method: "POST", url: "/_access/login", headers: { origin: "http://0.example.com" } } as never, res as never, "/_access/login", ctx, new TeamAuth({ origin }), async () => ({ token }));
        return state.status;
      };
      for (let i = 0; i < 3; i++) expect(await attempt(a, "wrong")).toBe(401);
      for (let i = 0; i < 3; i++) expect(await attempt(shared ? b : a, "wrong")).toBe(401);
      expect(await attempt(a, "right-token-0123456789abcdef")).toBe(429);
      expect(await attempt(b, "right-token-0123456789abcdef")).toBe(shared ? 429 : 200);
    });

    it("counts SCIM token failures across replicas", async () => {
      const s = fresh();
      const a = new FailureThrottle(1000, await s.counters());
      const b = new FailureThrottle(1000, await s.counters());
      for (let i = 0; i < 5; i++) await a.fail("203.0.113.9", 1000);
      for (let i = 0; i < 5; i++) await (shared ? b : a).fail("203.0.113.9", 1000);
      expect(await a.retryAfter("203.0.113.9", 2000)).toBeGreaterThan(0);
      if (shared) expect(await b.retryAfter("203.0.113.9", 2000)).toBeGreaterThan(0);
      await b.clear("203.0.113.9");
      if (shared) expect(await a.retryAfter("203.0.113.9", 2000)).toBe(0);
    });
  });
}
