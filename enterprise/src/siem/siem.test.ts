// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Offline. Every collector is a fake HTTP server on 127.0.0.1; the license key is generated in memory.
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAIN_HEADER, SiemConfigError, createSiemPush, parseChainHeader, parseSiemConfig, requestSiemBackfill, verifyChainBatches,
  type ChainProof, type SiemEvent, type SiemHandover, type SiemPush, type SiemQueue, type SiemSource,
} from "./index.js";

// ---------- license ----------
const pair = generateKeyPairSync("ed25519");
const KEYS = { t1: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const EXPIRES = "2027-12-01T00:00:00Z";
function token(features: string[]): string {
  const bytes = Buffer.from(JSON.stringify({ v: 1, id: "lic_siem", customer: "Test", seats: 5, features, issuedAt: "2026-12-01T00:00:00Z", expires: EXPIRES, kid: "t1" }), "utf8");
  return `${bytes.toString("base64url")}.${sign(null, bytes, pair.privateKey).toString("base64url")}`;
}
const LICENSED = { ZERO_LICENSE: token(["siem-push"]) };

// ---------- clock ----------
let clock = Date.parse("2027-06-01T00:00:00Z");
const now = () => clock;

// ---------- audit log and queue fakes ----------
class FakeLog implements SiemSource {
  events: SiemEvent[] = [];
  private head: string | null = null;
  add(n: number, action = "settings.update", outcome: SiemEvent["outcome"] = "ok"): void {
    for (let i = 0; i < n; i++) {
      const seq = (this.events.at(-1)?.seq ?? 0) + 1;
      const prev = this.head ?? "0".repeat(64);
      const hash = createHash("sha256").update(`${prev}:${seq}`).digest("hex");
      this.head = hash;
      this.events.push({ schema: "0.audit.v1", eventId: createHash("sha256").update(String(seq)).digest("hex").slice(0, 32), seq, ts: new Date(clock).toISOString(), actor: "owner", action, subject: `s${seq}`, outcome, detail: { key: "k" }, chainHash: hash, chainPrevHash: prev, cef: `CEF:0|0security|0security|1|${action}|${action}|3|cs1=s${seq}` });
    }
  }
  readAfter(afterId: number, limit: number) { return this.events.filter(event => event.seq > afterId).slice(0, limit); }
  latestId() { return this.events.at(-1)?.seq ?? 0; }
  oldestId() { return this.events[0]?.seq ?? 0; }
}

/** Stands in for the on-disk table: the same object can be handed to a second push to model a restart. */
function memoryQueue(): SiemQueue & { rows: Map<number, string>; meta: Map<string, string> } {
  const rows = new Map<number, string>(); const meta = new Map<string, string>();
  const sorted = () => [...rows.keys()].sort((a, b) => a - b);
  return {
    rows, meta,
    insert(items) { for (const item of items) if (!rows.has(item.id)) rows.set(item.id, item.payload); },
    read(afterId, limit) { return sorted().filter(id => id > afterId).slice(0, limit).map(id => ({ id, payload: rows.get(id)! })); },
    count(afterId = 0) { return sorted().filter(id => id > afterId).length; },
    bounds() { const ids = sorted(); return ids.length ? { first: ids[0]!, last: ids.at(-1)! } : null; },
    deleteThrough(id) { let n = 0; for (const key of sorted()) if (key <= id) { rows.delete(key); n++; } return n; },
    trimTo(keep) { const ids = sorted(); const drop = ids.slice(0, Math.max(0, ids.length - keep)); for (const id of drop) rows.delete(id); return drop.length; },
    clear() { rows.clear(); },
    getMeta(key) { return meta.get(key) ?? null; },
    setMeta(key, value) { meta.set(key, value); },
    deleteMeta(key) { meta.delete(key); },
    metaKeys(prefix) { return [...meta.keys()].filter(key => key.startsWith(prefix)).sort(); },
    transaction(fn) { return fn(); },
  };
}

// ---------- fake collector ----------
interface Received { path: string; headers: IncomingMessage["headers"]; body: string; status: number }
interface Collector { url: string; received: Received[]; reply: (req: Received) => { status: number; body?: string } }
const servers: Server[] = [];
const pushes: SiemPush[] = [];
afterEach(async () => {
  for (const push of pushes.splice(0)) await push.stop();
  for (const server of servers.splice(0)) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  clock = Date.parse("2027-06-01T00:00:00Z");
});
async function collector(reply: Collector["reply"] = () => ({ status: 200, body: "{}" })): Promise<Collector> {
  const c: Collector = { url: "", received: [], reply };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const got: Received = { path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8"), status: 0 };
      const answer = c.reply(got);
      got.status = answer.status;
      c.received.push(got);
      res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body ?? "");
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  c.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return c;
}

const ok = (status: number) => status >= 200 && status < 300;
const proofsOf = (c: Collector) => c.received.filter(r => ok(r.status) && r.headers[CHAIN_HEADER]).map(r => parseChainHeader(String(r.headers[CHAIN_HEADER]))!) as ChainProof[];

function start(config: string, log: SiemSource, queue = memoryQueue(), extra: { env?: Record<string, string>; lines?: string[]; handover?: SiemHandover } = {}): SiemPush {
  const push = createSiemPush({
    config: parseSiemConfig(config, { ...extra.env, SECRET_A: "tok-a", SECRET_B: "tok-b" }),
    queue, source: log, context: { host: "srv1", version: "1.2.3" }, ...(extra.handover ? { handover: extra.handover } : {}),
    env: { ...LICENSED, ...extra.env }, keys: KEYS, now, random: () => 0, timer: false,
    onStatus: line => extra.lines?.push(line),
  });
  if (!push) throw new Error("push did not start");
  pushes.push(push);
  return push;
}
const sinkJson = (sinks: unknown[], more: Record<string, unknown> = {}) => JSON.stringify({ sinks, ...more });

describe("SIEM config", () => {
  it("parses all five sink types from the file, secrets from the environment", () => {
    const config = parseSiemConfig(sinkJson([
      { name: "splunk", type: "splunk-hec", url: "https://splunk.example.net:8088", tokenEnv: "SECRET_A", index: "sec" },
      { name: "sentinel", type: "sentinel", endpoint: "https://dce.westeurope-1.ingest.monitor.azure.com", dcrId: "dcr-0123abcd", stream: "Custom-ZeroAudit_CL", tenantId: "tenant-1", clientId: "app-1", clientSecretEnv: "SECRET_B" },
      { name: "dd", type: "datadog", site: "datadoghq.eu", apiKeyEnv: "SECRET_A", tags: "env:prod" },
      { name: "es", type: "elastic", url: "https://es.example.net:9200", apiKeyEnv: "SECRET_B" },
      { name: "hook", type: "webhook", url: "https://hooks.example.net/in", format: "cef" },
    ]), { SECRET_A: "a", SECRET_B: "b" });
    expect(config.sinks.map(s => [s.name, s.url.toString()])).toEqual([
      ["splunk", "https://splunk.example.net:8088/services/collector/event"],
      ["sentinel", "https://dce.westeurope-1.ingest.monitor.azure.com/dataCollectionRules/dcr-0123abcd/streams/Custom-ZeroAudit_CL?api-version=2023-01-01"],
      ["dd", "https://http-intake.logs.datadoghq.eu/api/v2/logs"],
      ["es", "https://es.example.net:9200/_bulk"],
      ["hook", "https://hooks.example.net/in"],
    ]);
    expect(config.sinks[1]).toMatchObject({ tokenUrl: new URL("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token"), scope: "https://monitor.azure.com//.default" });
    expect(config.sinks[2]!.batchSize).toBeLessThanOrEqual(1000);
  });

  it("refuses inline secrets, plain http to another host, credentials in a URL, unset secret variables and duplicate names", () => {
    const bad = (sinks: unknown[], env: Record<string, string> = {}) => () => parseSiemConfig(sinkJson(sinks), env);
    expect(bad([{ name: "a", type: "webhook", url: "https://x.example", token: "inline" }])).toThrow(/do not write a secret/);
    expect(bad([{ name: "a", type: "webhook", url: "http://x.example" }])).toThrow(/plain http/);
    expect(bad([{ name: "a", type: "webhook", url: "https://u:p@x.example" }])).toThrow(/user name or password/);
    expect(bad([{ name: "a", type: "splunk-hec", url: "https://x.example", tokenEnv: "NOPE" }])).toThrow(/NOPE, which is not set/);
    expect(bad([{ name: "a", type: "webhook", url: "https://x.example" }, { name: "a", type: "webhook", url: "https://y.example" }])).toThrow(/Two sinks are named a/);
    expect(bad([{ name: "a", type: "kafka", url: "https://x.example" }])).toThrow(SiemConfigError);
    expect(bad([{ name: "a", type: "webhook", url: "https://x.example", tls: { certFile: "/nonexistent" } }])).toThrow(/could not be read/);
  });
});

describe("SIEM license gate", () => {
  it("does not start without siem-push and says why, without throwing", () => {
    const lines: string[] = [];
    const push = createSiemPush({ config: parseSiemConfig(sinkJson([{ name: "h", type: "webhook", url: "http://127.0.0.1:9/x" }]), {}), queue: memoryQueue(), source: new FakeLog(), context: { host: "h" }, env: { ZERO_LICENSE: token(["audit-export"]) }, keys: KEYS, now, timer: false, onStatus: line => lines.push(line) });
    expect(push).toBeNull();
    expect(lines.join("\n")).toMatch(/SIEM push is not running/);
  });

  it("pauses past grace, keeps its place, and resumes after renewal", async () => {
    const hook = await collector();
    const log = new FakeLog(); const queue = memoryQueue(); const lines: string[] = [];
    const env: Record<string, string> = { ...LICENSED };
    const push = createSiemPush({ config: parseSiemConfig(sinkJson([{ name: "h", type: "webhook", url: `${hook.url}/in` }]), {}), queue, source: log, context: { host: "h" }, env, keys: KEYS, now, random: () => 0, timer: false, onStatus: line => lines.push(line) })!;
    pushes.push(push);
    log.add(2); await push.poll();
    expect(hook.received).toHaveLength(1);
    clock = Date.parse(EXPIRES) + 60 * 86_400_000; // past the 30 days of grace
    log.add(3); await push.poll();
    expect(hook.received).toHaveLength(1);
    expect(push.health().sinks[0]!.state).toBe("paused");
    expect(lines.join("\n")).toMatch(/paused.*grace period has ended/);
    clock = Date.parse("2027-06-02T00:00:00Z"); // a renewed key, modelled by moving back inside the validity
    await push.poll();
    expect(hook.received).toHaveLength(2);
    expect(hook.received[1]!.body.trim().split("\n").map(line => JSON.parse(line).seq)).toEqual([3, 4, 5]);
  });

  it("backfill requests need the license too", () => {
    expect(requestSiemBackfill(memoryQueue(), 1, undefined, {}, new Date(clock), KEYS)).toMatch(/license/i);
    const queue = memoryQueue();
    expect(requestSiemBackfill(queue, 1, "h", LICENSED, new Date(clock), KEYS)).toBeNull();
    expect(queue.getMeta("backfill:h")).toBe("1");
  });
});

describe("SIEM connectors against fake collectors", () => {
  it("Splunk HEC: Splunk token, one JSON event per line, index and sourcetype", async () => {
    const c = await collector(() => ({ status: 200, body: '{"text":"Success","code":0}' }));
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "splunk", type: "splunk-hec", url: c.url, tokenEnv: "SECRET_A", index: "sec" }]), log);
    log.add(3); await push.poll();
    const [req] = c.received;
    expect(req!.path).toBe("/services/collector/event");
    expect(req!.headers.authorization).toBe("Splunk tok-a");
    const events = req!.body.split("\n").map(line => JSON.parse(line));
    expect(events.map(e => e.event.seq)).toEqual([1, 2, 3]);
    expect(events[0]).toMatchObject({ host: "srv1", sourcetype: "0security:audit", source: "0security", index: "sec", fields: { seq: "1" } });
    expect(events[0].event.chainHash).toMatch(/^[0-9a-f]{64}$/);
    expect(proofsOf(c)[0]).toMatchObject({ first: 1, last: 3, count: 3, linked: true, sink: "splunk" });
  });

  it("Splunk HEC: a 503 (server busy) is retried, a 403 (bad token) stops the sink as down with the HEC code", async () => {
    let status = 403;
    const c = await collector(() => ({ status, body: status === 403 ? '{"text":"Invalid token","code":4}' : "{}" }));
    const log = new FakeLog(); const lines: string[] = [];
    const push = start(sinkJson([{ name: "splunk", type: "splunk-hec", url: c.url, tokenEnv: "SECRET_A" }]), log, memoryQueue(), { lines });
    log.add(1); await push.poll();
    const health = push.health().sinks[0]!;
    expect(health).toMatchObject({ state: "down", attempts: 1, lastError: "collector answered HTTP 403 (HEC code 4)" });
    expect(lines.join("\n")).toMatch(/SIEM sink splunk .* is down/);
    status = 200; clock += 301_000; await push.poll();
    expect(push.health().sinks[0]).toMatchObject({ state: "ok", lastDeliveredId: 1 });
    expect(lines.join("\n")).toMatch(/recovered/);
  });

  it("Sentinel: client-credentials sign-in, Bearer upload to the DCR stream, token reused and refreshed on 401", async () => {
    let tokens = 0; let uploads401 = 0;
    const c = await collector(req => {
      if (req.path.endsWith("/oauth2/v2.0/token")) { tokens++; return { status: 200, body: JSON.stringify({ access_token: `at-${tokens}`, expires_in: 3600, token_type: "Bearer" }) }; }
      if (uploads401 === 0 && req.headers.authorization === "Bearer at-1") { uploads401++; return { status: 401 }; } // the first token is refused once
      return { status: 204 };
    });
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "sentinel", type: "sentinel", endpoint: c.url, dcrId: "dcr-abc", stream: "Custom-ZeroAudit_CL", tenantId: "t1", clientId: "app", clientSecretEnv: "SECRET_B", authorityHost: c.url }]), log);
    log.add(2); await push.poll(); // sign-in, upload answered 401
    clock += 2_000; await push.poll(); // sign in again, upload accepted
    log.add(1); await push.poll(); // token reused
    const tokenCalls = c.received.filter(r => r.path === "/t1/oauth2/v2.0/token");
    expect(tokenCalls).toHaveLength(2);
    expect(new URLSearchParams(tokenCalls[0]!.body).get("grant_type")).toBe("client_credentials");
    expect(new URLSearchParams(tokenCalls[0]!.body).get("client_secret")).toBe("tok-b");
    const uploads = c.received.filter(r => r.path.startsWith("/dataCollectionRules/dcr-abc/streams/Custom-ZeroAudit_CL?api-version=2023-01-01"));
    expect(uploads.map(u => u.status)).toEqual([401, 204, 204]);
    expect(uploads[2]!.headers.authorization).toBe("Bearer at-2");
    expect(JSON.parse(uploads[1]!.body)[0]).toMatchObject({ Seq: 1, Action: "settings.update", Outcome: "ok", Computer: "srv1", ChainHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(push.health().sinks[0]!.lastDeliveredId).toBe(3);
  });

  it("Datadog: DD-API-KEY, JSON array of log items with status by outcome, 202 accepted", async () => {
    const c = await collector(() => ({ status: 202, body: "{}" }));
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "dd", type: "datadog", url: `${c.url}/api/v2/logs`, apiKeyEnv: "SECRET_A", tags: "env:prod" }]), log);
    log.add(1, "auth.login", "denied"); await push.poll();
    const [req] = c.received;
    expect(req!.headers["dd-api-key"]).toBe("tok-a");
    expect(JSON.parse(req!.body)[0]).toMatchObject({ ddsource: "0security", service: "0security", hostname: "srv1", status: "warn", ddtags: "env:prod", audit: { action: "auth.login", outcome: "denied" } });
  });

  it("Elastic: _bulk create keyed by eventId in ECS; a 409 conflict counts as already delivered", async () => {
    const stored = new Set<string>();
    const c = await collector(req => {
      const lines = req.body.trim().split("\n");
      const items = [];
      for (let i = 0; i < lines.length; i += 2) {
        const id = JSON.parse(lines[i]!).create._id as string;
        items.push({ create: stored.has(id) ? { status: 409, error: { type: "version_conflict_engine_exception" } } : { status: 201 } });
        stored.add(id);
      }
      return { status: 200, body: JSON.stringify({ errors: items.some(item => item.create.status !== 201), items }) };
    });
    const log = new FakeLog(); const queue = memoryQueue();
    const push = start(sinkJson([{ name: "es", type: "elastic", url: c.url, apiKeyEnv: "SECRET_B", index: "logs-zero-default" }]), log, queue);
    log.add(2); await push.poll();
    const [action, doc] = c.received[0]!.body.split("\n").map(line => line && JSON.parse(line));
    expect(c.received[0]!.path).toBe("/_bulk");
    expect(c.received[0]!.headers.authorization).toBe("ApiKey tok-b");
    expect(action).toEqual({ create: { _index: "logs-zero-default", _id: log.events[0]!.eventId } });
    expect(doc).toMatchObject({ "@timestamp": log.events[0]!.ts, event: { id: log.events[0]!.eventId, sequence: 1, outcome: "success", dataset: "0security.audit" }, user: { name: "owner" }, host: { name: "srv1" } });
    // Re-send everything (a backfill): every item conflicts, and the sink still counts it as delivered.
    expect(requestSiemBackfill(queue, 1, "es", LICENSED, new Date(clock), KEYS)).toBeNull();
    await push.poll();
    expect(c.received).toHaveLength(2);
    expect(stored.size).toBe(2);
    expect(push.health().sinks[0]).toMatchObject({ state: "ok", lastDeliveredId: 2, attempts: 0 });
  });

  it("Elastic: a mapping refusal on one item fails the batch for the operator, a 429 item retries", async () => {
    let mode: "refuse" | "throttle" = "refuse";
    const c = await collector(() => ({ status: 200, body: JSON.stringify({ errors: true, items: [{ create: mode === "refuse" ? { status: 400, error: { type: "mapper_parsing_exception" } } : { status: 429 } }] }) }));
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "es", type: "elastic", url: c.url, apiKeyEnv: "SECRET_B" }]), log);
    log.add(1); await push.poll();
    expect(push.health().sinks[0]).toMatchObject({ state: "down", lastError: expect.stringMatching(/mapper_parsing_exception/) });
    mode = "throttle"; clock += 301_000; await push.poll();
    expect(push.health().sinks[0]).toMatchObject({ state: "retrying", lastError: expect.stringMatching(/retry/) });
  });

  it("webhook: NDJSON with bearer token and an HMAC signature over timestamp and body; JSON batch and CEF lines", async () => {
    const c = await collector();
    const log = new FakeLog();
    const push = start(sinkJson([
      { name: "nd", type: "webhook", url: `${c.url}/nd`, tokenEnv: "SECRET_A", hmacSecretEnv: "SECRET_B" },
      { name: "js", type: "webhook", url: `${c.url}/js`, format: "json" },
      { name: "cef", type: "webhook", url: `${c.url}/cef`, format: "cef" },
    ]), log);
    log.add(2); await push.poll();
    const by = (path: string) => c.received.find(r => r.path === path)!;
    const nd = by("/nd");
    expect(nd.headers.authorization).toBe("Bearer tok-a");
    const expected = createHmac("sha256", "tok-b").update(`${nd.headers["x-0security-timestamp"]}.${nd.body}`).digest("hex");
    expect(nd.headers["x-0security-signature"]).toBe(`sha256=${expected}`);
    expect(nd.body.trim().split("\n").map(line => JSON.parse(line).eventId)).toEqual(log.events.map(e => e.eventId));
    const js = JSON.parse(by("/js").body);
    expect(js).toMatchObject({ schema: "0.siem.batch.v1", sink: "js", chain: { first: 1, last: 2, linked: true } });
    expect(js.events).toHaveLength(2);
    expect(by("/cef").body.trim().split("\n")).toEqual(log.events.map(e => e.cef));
    expect(by("/js").headers["idempotency-key"]).toMatch(/^js-1-2-[0-9a-f]{16}$/);
  });
});

describe("SIEM delivery guarantees", () => {
  it("outage then recovery: nothing is lost, order is kept, the batches verify as one unbroken chain", async () => {
    let up = false;
    const c = await collector(() => ({ status: up ? 200 : 503 }));
    const log = new FakeLog(); const lines: string[] = [];
    const push = start(sinkJson([{ name: "hook", type: "webhook", url: c.url, batchSize: 4 }], { downAfterAttempts: 3 }), log, memoryQueue(), { lines });
    for (let i = 0; i < 4; i++) { log.add(3); clock += 120_000; await push.poll(); }
    const down = push.health().sinks[0]!;
    expect(down.state).toBe("down");
    expect(down.lagEvents).toBe(12);
    expect(down.lastDeliveredId).toBe(0);
    expect(lines.join("\n")).toMatch(/hook .* is down after 3 failed attempts: collector answered HTTP 503/);
    up = true; clock += 600_000; await push.poll();
    const seqs = c.received.filter(r => ok(r.status)).flatMap(r => r.body.trim().split("\n").map(line => JSON.parse(line).seq));
    expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(verifyChainBatches(proofsOf(c))).toBeNull();
    expect(push.health().sinks[0]).toMatchObject({ state: "ok", lagEvents: 0, lastDeliveredId: 12 });
    expect(lines.join("\n")).toMatch(/hook .* recovered; delivered through id \d+/);
  });

  it("two replicas on one shared audit log: only the leader sends, and a new leader continues where the last one stopped", async () => {
    const c = await collector();
    const log = new FakeLog();
    // The shared log answers with promises, as the shared database does.
    const shared: SiemSource = { readAfter: async (afterId, limit) => log.readAfter(afterId, limit), latestId: async () => log.latestId(), oldestId: async () => log.oldestId() };
    let place: number | null = null;
    let leader: "a" | "b" = "a";
    const handover = (name: "a" | "b"): SiemHandover => ({ mayRun: () => leader === name, load: async () => place, save: async id => { place = id; } });
    const config = sinkJson([{ name: "hook", type: "webhook", url: c.url, batchSize: 50 }]);
    const linesB: string[] = [];
    const a = start(config, shared, memoryQueue(), { handover: handover("a") });
    const b = start(config, shared, memoryQueue(), { handover: handover("b"), lines: linesB });
    const sent = () => c.received.filter(r => ok(r.status)).flatMap(r => r.body.trim().split("\n").map(line => JSON.parse(line).seq as number));
    await a.poll(); await b.poll(); // A starts after the newest event (none yet)
    log.add(3);
    await a.poll(); await b.poll();
    expect(sent()).toEqual([1, 2, 3]);
    expect(b.health().paused).toMatch(/Another replica leads/);
    expect(linesB.join("\n")).toMatch(/SIEM push paused\. Another replica leads/);
    // A stops leading (it died or drained). Events written meanwhile reach the collector once, from B.
    leader = "b";
    log.add(2);
    await a.poll(); await b.poll();
    expect(sent()).toEqual([1, 2, 3, 4, 5]);
    // Back to A: its own queue is behind, so it starts at the shared place and sends nothing twice.
    leader = "a";
    log.add(1);
    await b.poll(); await a.poll();
    expect(sent()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(verifyChainBatches(proofsOf(c))).toBeNull();
  });

  it("without a handover two replicas both send every event", async () => {
    const c = await collector();
    const log = new FakeLog();
    const config = sinkJson([{ name: "hook", type: "webhook", url: c.url, batchSize: 50 }]);
    const a = start(config, log); const b = start(config, log);
    log.add(2);
    await a.poll(); await b.poll();
    expect(c.received.filter(r => ok(r.status)).flatMap(r => r.body.trim().split("\n").map(line => JSON.parse(line).seq as number)).sort()).toEqual([1, 1, 2, 2]);
  });

  it("backs off exponentially between failed attempts", async () => {
    const c = await collector(() => ({ status: 500 }));
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "hook", type: "webhook", url: c.url }]), log);
    log.add(1); await push.poll();
    expect(c.received).toHaveLength(1);
    await push.poll(); expect(c.received).toHaveLength(1); // not due yet
    clock += 600; await push.poll(); expect(c.received).toHaveLength(2); // first delay 1 s * [0.5, 1)
    clock += 600; await push.poll(); expect(c.received).toHaveLength(2); // second delay is longer
    clock += 1_000; await push.poll(); expect(c.received).toHaveLength(3);
  });

  it("restart mid-batch: a batch the collector stored but did not acknowledge is re-sent once, and the collector can deduplicate it", async () => {
    let crash = true;
    const seen = new Map<string, number>();
    const c = await collector(req => {
      for (const line of req.body.trim().split("\n")) { const id = JSON.parse(line).eventId as string; seen.set(id, (seen.get(id) ?? 0) + 1); }
      return { status: crash ? 500 : 200 }; // stored, then the answer is lost
    });
    const log = new FakeLog(); const queue = memoryQueue();
    const first = start(sinkJson([{ name: "hook", type: "webhook", url: c.url }]), log, queue);
    log.add(5); await first.poll();
    await first.stop(); pushes.splice(pushes.indexOf(first), 1);
    // The server restarts on the same queue. Events written meanwhile are picked up too.
    log.add(2); crash = false; clock += 1_000;
    const second = start(sinkJson([{ name: "hook", type: "webhook", url: c.url }]), log, queue);
    await second.poll();
    expect([...seen.values()].filter(n => n === 2)).toHaveLength(5); // the five of the lost batch arrived twice
    expect(seen.size).toBe(7);
    expect(verifyChainBatches(proofsOf(c))).toBeNull();
    expect(second.health().sinks[0]).toMatchObject({ lastDeliveredId: 7, lagEvents: 0 });
    expect(queue.count()).toBe(0); // delivered rows leave the queue
  });

  it("keeps events for a sink that is down while another sink delivers, and only trims what every sink has", async () => {
    const good = await collector(); const bad = await collector(() => ({ status: 503 }));
    const log = new FakeLog(); const queue = memoryQueue();
    const push = start(sinkJson([{ name: "good", type: "webhook", url: good.url }, { name: "bad", type: "webhook", url: bad.url }]), log, queue);
    log.add(4); await push.poll();
    expect(push.health().sinks.map(s => [s.name, s.lastDeliveredId])).toEqual([["good", 4], ["bad", 0]]);
    expect(queue.count()).toBe(4);
  });

  it("routes by action prefix and outcome", async () => {
    const c = await collector();
    const log = new FakeLog();
    const push = start(sinkJson([{ name: "denials", type: "webhook", url: c.url, route: { actions: ["auth"], outcomes: ["denied"] } }]), log);
    log.add(1, "auth.login", "denied"); log.add(1, "auth.login", "ok"); log.add(1, "authx.other", "denied"); log.add(1, "auth", "denied");
    await push.poll();
    expect(c.received.flatMap(r => r.body.trim().split("\n").map(line => JSON.parse(line).seq))).toEqual([1, 4]);
    expect(push.health().sinks[0]!.lagEvents).toBe(0);
  });

  it("backfill re-sends history from an id; a new sink starts at the newest event", async () => {
    const c = await collector();
    const log = new FakeLog(); const queue = memoryQueue(); const lines: string[] = [];
    log.add(5);
    const push = start(sinkJson([{ name: "hook", type: "webhook", url: c.url }]), log, queue, { lines });
    await push.poll();
    expect(c.received).toHaveLength(0); // history is not sent on its own
    log.add(1); await push.poll();
    expect(c.received.map(r => r.body.trim().split("\n").length)).toEqual([1]);
    expect(requestSiemBackfill(queue, 2, undefined, LICENSED, new Date(clock), KEYS)).toBeNull();
    await push.poll();
    expect(c.received[1]!.body.trim().split("\n").map(line => JSON.parse(line).seq)).toEqual([2, 3, 4, 5, 6]);
    expect(lines.join("\n")).toMatch(/re-sending the audit log from id 2 to hook/);
    expect(queue.metaKeys("backfill:")).toEqual([]);
  });

  it("the queue cap drops the oldest undelivered events and counts them", async () => {
    const c = await collector(() => ({ status: 503 }));
    const log = new FakeLog(); const queue = memoryQueue(); const lines: string[] = [];
    const push = start(sinkJson([{ name: "hook", type: "webhook", url: c.url }], { maxQueued: 100 }), log, queue, { lines });
    log.add(150); await push.poll();
    expect(queue.count()).toBe(100);
    expect(push.health().droppedByCap).toBe(50);
    expect(lines.join("\n")).toMatch(/queue is full/);
    c.reply = () => ({ status: 200 }); clock += 600_000; await push.poll();
    expect(push.health().sinks[0]).toMatchObject({ dropped: 50, lastDeliveredId: 150 });
    // The gap shows in the chain proof: the first delivered batch does not link to anything the collector holds.
    expect(proofsOf(c)[0]!.first).toBe(51);
  });

  it("verifyChainBatches finds a dropped batch", () => {
    const log = new FakeLog(); log.add(6);
    const proof = (from: number, to: number): ChainProof => ({ v: 1, sink: "x", first: from, last: to, count: to - from + 1, prev: log.events[from - 1]!.chainPrevHash, head: log.events[to - 1]!.chainHash, linked: true, digest: "" });
    expect(verifyChainBatches([proof(1, 2), proof(3, 4), proof(5, 6)])).toBeNull();
    expect(verifyChainBatches([proof(1, 2), proof(5, 6)])).toMatch(/gap between batch 1-2 and 5-6/);
  });
});
