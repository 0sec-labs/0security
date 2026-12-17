// Team and access-token sign-in on the session store. Memory is the default; PostgreSQL runs when
// ZERO_TEST_POSTGRES_URL names a server. Two TeamAuth or guard objects stand for two replicas.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySessionStore, type SessionStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { TeamAuth, hashTeamPassword, type TeamConfig } from "./web/team-auth.js";
import { ServerModeGuard } from "./web/server-mode.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";

const origin = "http://127.0.0.1:48123";
const TOKEN = "access-token-for-tests-0123456789abcdef";
let passwordHash: string;
beforeAll(async () => { passwordHash = await hashTeamPassword("correct horse battery"); });
const config = (): TeamConfig => ({ workspace: { id: "team", name: "Team" }, users: [
  { id: "alex", name: "Alex", role: "viewer", passwordHash }, { id: "sam", name: "Sam", role: "editor", passwordHash },
] });
const cookieReq = (setCookie: string) => ({ headers: { cookie: setCookie.split(";")[0]! } });

interface Backend { name: string; team(): Promise<SessionStore>; access(): Promise<SessionStore>; done(): Promise<void> }

const memory: Backend = {
  name: "memory",
  team: async () => new MemorySessionStore(),
  access: async () => new MemorySessionStore(),
  done: async () => undefined,
};

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
function postgres(): Backend {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  let restore: (() => void) | undefined;
  const handles: Array<{ store: SessionStore; accessStore: SessionStore }> = [];
  const open = async () => { restore ??= applyTestLicense(["ha"]); const h = (await openHaSessionStore(env(), { schema }))!; handles.push(h); return h; };
  return {
    name: "Postgres",
    // Each call is a separate pool and store object on the same schema, like another replica.
    team: async () => (await open()).store,
    access: async () => (await open()).accessStore,
    done: async () => { for (const h of handles.splice(0)) await h.store.close(); await dropTestSchema(env(), schema); restore?.(); },
  };
}

const ctx = { authority: "0.example.com", https: false, clientIp: "198.51.100.7", viaTrustedProxy: false };
function fakeRes() {
  const state: { status: number; headers: Record<string, unknown> } = { status: 0, headers: {} };
  const res = {
    statusCode: 0, headersSent: false,
    setHeader(name: string, value: unknown) { state.headers[name.toLowerCase()] = value; },
    getHeader(name: string) { return state.headers[name.toLowerCase()]; },
    writeHead(status: number, headers?: Record<string, unknown>) { state.status = status; for (const [k, v] of Object.entries(headers ?? {})) state.headers[k.toLowerCase()] = v; return res; },
    end() { state.status ||= res.statusCode; },
  };
  return { res, state };
}
const noTeam = () => new TeamAuth({ origin });

for (const backend of [memory, ...(POSTGRES_URL ? [postgres()] : [])]) {
  describe(`sign-in sessions on ${backend.name}`, () => {
    const cleanups: Array<() => Promise<void>> = [];
    afterAll(async () => { for (const c of cleanups.splice(0)) await c(); });
    const fresh = () => { const b = backend === memory ? memory : postgres(); cleanups.push(b.done); return b; };

    it("signs in on one replica and resolves the session on the other, or only locally in memory", async () => {
      const b = fresh();
      const a = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const other = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const signedIn = await a.login({ userId: "alex", password: "correct horse battery" });
      const seen = await other.resolveSession(cookieReq(signedIn.setCookie));
      if (backend.name === "memory") expect(seen).toBeNull();
      else expect(seen).toMatchObject({ userId: "alex", role: "viewer" });
    });

    it("ends a session on every replica when one replica logs it out", async () => {
      const shared = backend.name !== "memory";
      const b = fresh();
      const a = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const other = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const signedIn = await a.login({ userId: "sam", password: "correct horse battery" });
      await other.logout(cookieReq(signedIn.setCookie));
      if (shared) expect(await a.resolveSession(cookieReq(signedIn.setCookie))).toBeNull();
      else expect(await a.resolveSession(cookieReq(signedIn.setCookie))).not.toBeNull();
      await a.logout(cookieReq(signedIn.setCookie));
      expect(await a.resolveSession(cookieReq(signedIn.setCookie))).toBeNull();
    });

    it("revokes every session of an account seen from another replica", async () => {
      const b = fresh();
      const a = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const other = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const one = await a.login({ userId: "alex", password: "correct horse battery" });
      const two = await other.login({ userId: "alex", password: "correct horse battery" });
      expect(await a.revokeSessions("alex")).toBe(backend.name === "memory" ? 1 : 2);
      if (backend.name !== "memory") expect(await other.resolveSession(cookieReq(two.setCookie))).toBeNull();
      expect(await a.resolveSession(cookieReq(one.setCookie))).toBeNull();
    });

    it("keeps the default memory store inside one TeamAuth", async () => {
      const a = new TeamAuth({ origin, config: config() });
      const signedIn = await a.login({ userId: "alex", password: "correct horse battery" });
      expect(await a.resolveSession(cookieReq(signedIn.setCookie))).toMatchObject({ userId: "alex" });
      const restarted = new TeamAuth({ origin, config: config() });
      expect(await restarted.resolveSession(cookieReq(signedIn.setCookie))).toBeNull();
    });

    it("shares access-token gate sessions between replicas, and keeps them apart from team sessions", async () => {
      const b = fresh();
      const accessA = await b.access();
      const accessB = await b.access();
      const guardA = new ServerModeGuard({ allowedHosts: ["0.example.com"], trustedProxies: [], accessToken: TOKEN, sessions: accessA });
      const guardB = new ServerModeGuard({ allowedHosts: ["0.example.com"], trustedProxies: [], accessToken: TOKEN, sessions: accessB });
      const { res, state } = fakeRes();
      await guardA.handleAccessRoute({ method: "POST", url: "/_access/login", headers: { origin: "http://0.example.com" } } as never, res as never, "/_access/login", ctx, noTeam(), async () => ({ token: TOKEN }));
      expect(state.status).toBe(200);
      const cookie = String(state.headers["set-cookie"]);
      const seen = await guardB.isAuthenticated({ headers: { cookie: cookie.split(";")[0]! } }, noTeam());
      expect(seen).toBe(backend.name !== "memory");
      // A team session id is not an access session.
      const team = new TeamAuth({ origin, config: config(), sessions: await b.team() });
      const teamSession = await team.login({ userId: "alex", password: "correct horse battery" });
      expect(await accessB.get(teamSession.sessionId, Date.now())).toBeNull();
    });
  });
}
