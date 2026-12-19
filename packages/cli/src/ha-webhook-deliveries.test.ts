// One webhook delivery that reaches two replicas starts work once when the replicas share delivery claims.
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { SHARED_STORE_SQLITE_DDL, SharedWebhookDeliveryStore, SqliteSharedSql, type WebhookDeliveryStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { configureAudit } from "./web/audit.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { FileWebhookSecretBackend } from "@0/engine/storage";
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

/** Two replicas, each with its own receivers, reading one secret directory (a stand-in for the shared secrets). */
async function replicas(shared: [WebhookDeliveryStore, WebhookDeliveryStore] | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-webhooks-"));
  dirs.push(dir);
  configureAudit(join(dir, "audit.db"));
  const backend = new FileWebhookSecretBackend(dir);
  const signedSecret = await new SignedWebhookSecrets(backend).rotate(TRIGGER);
  const githubSecret = (await githubWebhookSecrets(backend).create())!;
  const started: string[] = [];
  const replica = async (name: string, deliveries?: WebhookDeliveryStore) => {
    const signed = new SignedWebhookReceiver({ secrets: new SignedWebhookSecrets(backend), ...(deliveries ? { deliveries } : {}), dispatcher: () => ({ deliver: async id => { started.push(`${name}:signed:${id}`); return true; } }) });
    const github = new GitHubWebhookReceiver({ secrets: githubWebhookSecrets(backend), ...(deliveries ? { deliveries } : {}), dispatcher: () => ({ targets: () => [{ id: "pr-trigger" }], check: async id => { started.push(`${name}:github:${id}`); return true; } }) });
    const post = await listen((req, res) => { void (req.url === "/github" ? github.handle(req, res, "127.0.0.1") : signed.handle(req, res, "127.0.0.1", TRIGGER)); });
    return { post, settled: async () => { await signed.settled(); await github.settled(); } };
  };
  const a = await replica("a", shared?.[0]);
  const b = await replica("b", shared?.[1]);
  const body = JSON.stringify({ message: "deploy done" });
  const ts = Math.floor(Date.now() / 1000);
  const signedHeaders = { "x-0-signature-256": signOwn(signedSecret, ts, Buffer.from(body)), "x-0-timestamp": String(ts), "x-0-delivery": "delivery-0001" };
  const pr = JSON.stringify({ action: "synchronize", repository: { full_name: "acme/app" }, pull_request: { number: 7, state: "open", draft: false, base: { ref: "main" }, head: { sha: "a".repeat(40) }, title: "t" } });
  const githubHeaders = { "x-github-event": "pull_request", "x-github-delivery": "gh-delivery-0001", "x-hub-signature-256": `sha256=${createHmac("sha256", githubSecret).update(pr).digest("hex")}` };
  const sendBoth = async () => {
    const statuses = await Promise.all([a.post("/signed", body, signedHeaders), b.post("/signed", body, signedHeaders), a.post("/github", pr, githubHeaders), b.post("/github", pr, githubHeaders)]);
    await a.settled(); await b.settled();
    return statuses;
  };
  return { started, sendBoth };
}

const sharedOverSqlite = (): [WebhookDeliveryStore, WebhookDeliveryStore] => {
  const dir = mkdtempSync(join(tmpdir(), "zero-ha-deliveries-"));
  dirs.push(dir);
  const db = new SqliteSharedSql(join(dir, "shared.db"), SHARED_STORE_SQLITE_DDL);
  return [new SharedWebhookDeliveryStore(db), new SharedWebhookDeliveryStore(db)];
};

describe("webhook deliveries across two replicas", () => {
  it("without shared claims each replica starts the same delivery", async () => {
    const r = await replicas(undefined);
    expect(await r.sendBoth()).toEqual([202, 202, 202, 202]);
    expect(r.started.filter(s => s.includes(":signed:"))).toHaveLength(2);
    expect(r.started.filter(s => s.includes(":github:"))).toHaveLength(2);
  });

  it("with shared claims the delivery starts once, and a resend is ignored on either replica", async () => {
    const r = await replicas(sharedOverSqlite());
    expect(await r.sendBoth()).toEqual([202, 202, 202, 202]);
    expect(r.started.filter(s => s.includes(":signed:"))).toHaveLength(1);
    expect(r.started.filter(s => s.includes(":github:"))).toHaveLength(1);
    await r.sendBoth();
    expect(r.started).toHaveLength(2);
  });

  it("answers 503 when the shared claims cannot be reached, so the sender retries", async () => {
    const broken: WebhookDeliveryStore = { claim: async () => { throw new Error("down"); }, release: async () => undefined };
    const r = await replicas([broken, broken]);
    expect(await r.sendBoth()).toEqual([503, 503, 503, 503]);
    expect(r.started).toEqual([]);
  });
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("webhook deliveries across two replicas on Postgres (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  it("each replica on its own handle: the delivery starts once", async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    const a = (await openHaSessionStore(env(), { schema }))!;
    const b = (await openHaSessionStore(env(), { schema }))!;
    try {
      const r = await replicas([a.webhookDeliveries, b.webhookDeliveries]);
      expect(await r.sendBoth()).toEqual([202, 202, 202, 202]);
      expect(r.started.filter(s => s.includes(":signed:"))).toHaveLength(1);
      expect(r.started.filter(s => s.includes(":github:"))).toHaveLength(1);
    } finally { await a.store.close(); await b.store.close(); }
  });
});
