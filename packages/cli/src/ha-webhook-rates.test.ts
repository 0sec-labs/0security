// The webhook rate limits across two replicas (docs/design/ha-server.md, Phase 5). Each replica keeps its own window;
// with shared rate windows the per-client and route-wide limits hold for both replicas together. Runs on an in-memory
// shared counter store, and on PostgreSQL (each replica on its own handle) when ZERO_TEST_POSTGRES_URL is set.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FileWebhookSecretBackend, MemoryCounterStore, type CounterStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { configureAudit } from "./web/audit.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { GitHubWebhookReceiver, githubWebhookSecrets } from "./web/github-webhook.js";
import { SignedWebhookReceiver, SignedWebhookSecrets, signOwn } from "./web/signed-webhook.js";

const TRIGGER = "0b9f5d1e-3c5a-4c7e-9a52-1d6f2a7b8c90";
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  configureAudit(null);
  for (const server of servers.splice(0)) await new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
});
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function listen(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return (path: string, body: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...headers } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
    req.on("error", reject); req.end(body);
  });
}

/** Two replicas with low limits: 3 requests per client and 2 signed deliveries per minute on each. */
async function replicas(rates: [CounterStore, CounterStore] | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-rates-"));
  dirs.push(dir);
  configureAudit(join(dir, "audit.db"));
  const backend = new FileWebhookSecretBackend(dir);
  const secret = await new SignedWebhookSecrets(backend).rotate(TRIGGER);
  await githubWebhookSecrets(backend).create();
  const replica = async (shared?: CounterStore) => {
    const limits = { sourceLimitPerMinute: 3, globalLimitPerMinute: 2, ...(shared ? { rates: shared } : {}) };
    const signed = new SignedWebhookReceiver({ secrets: new SignedWebhookSecrets(backend), ...limits, sourceLimitPerMinute: 100, dispatcher: () => ({ deliver: async () => true }) });
    const github = new GitHubWebhookReceiver({ secrets: githubWebhookSecrets(backend), ...limits, dispatcher: () => ({ targets: () => [], check: async () => true }) });
    return listen((req, res) => { void (req.url === "/github" ? github.handle(req, res, "203.0.113.9") : signed.handle(req, res, "203.0.113.9", TRIGGER)); });
  };
  const a = await replica(rates?.[0]);
  const b = await replica(rates?.[1]);
  /** Unsigned GitHub requests: refused with 401 after the per-client window, or 429 once it is used up. */
  const github = async () => {
    const out: number[] = [];
    for (const post of [a, b, a, b, a, b]) out.push(await post("/github", "{}", { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }));
    return out;
  };
  /** Valid signed deliveries with distinct ids: accepted until the route-wide window is used up. */
  const signed = async () => {
    const out: number[] = [];
    let n = 0;
    for (const post of [a, b, a, b]) {
      const body = JSON.stringify({ n: ++n });
      const ts = Math.floor(Date.now() / 1000);
      out.push(await post("/signed", body, { "x-0-signature-256": signOwn(secret, ts, Buffer.from(body)), "x-0-timestamp": String(ts), "x-0-delivery": `delivery-${randomBytes(4).toString("hex")}` }));
    }
    return out;
  };
  return { github, signed };
}

const count = (statuses: number[], status: number) => statuses.filter(s => s === status).length;

describe("webhook rate limits across two replicas", () => {
  it("without shared windows each replica gives the client and the route a fresh budget", async () => {
    const r = await replicas(undefined);
    expect(count(await r.github(), 429)).toBe(0);
    expect(count(await r.signed(), 429)).toBe(0);
  });

  it("with shared windows the limits hold for both replicas together", async () => {
    const shared = new MemoryCounterStore();
    const r = await replicas([shared, shared]);
    expect(await r.github()).toEqual([401, 401, 401, 429, 429, 429]);
    const signed = await r.signed();
    expect(count(signed, 202)).toBe(2);
    expect(count(signed, 429)).toBe(2);
  });

  it("falls back to each replica's own window when the shared counters cannot be reached", async () => {
    const broken = new MemoryCounterStore();
    broken.update = async () => { throw new Error("down"); };
    const r = await replicas([broken, broken]);
    expect(count(await r.github(), 429)).toBe(0);
  });
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("webhook rate limits on Postgres (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  it("each replica on its own handle: the limits hold for both together", async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const a = (await openHaSessionStore(env(), { schema }))!;
    const b = (await openHaSessionStore(env(), { schema }))!;
    try {
      const r = await replicas([a.counters, b.counters]);
      expect(await r.github()).toEqual([401, 401, 401, 429, 429, 429]);
      expect(count(await r.signed(), 429)).toBe(2);
    } finally { await a.store.close(); await b.store.close(); }
  });
});
