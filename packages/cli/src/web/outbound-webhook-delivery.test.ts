import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildWebhookEnvelope, verifyWebhookSignature } from "@0/engine";
import { backoffMs, deliverWebhook, displayUrl, webhookUrlProblem } from "./outbound-webhook-delivery.js";

interface Received { headers: IncomingMessage["headers"]; body: string }
let server: Server | undefined;
afterEach(async () => { await new Promise<void>(done => (server ? server.close(() => done()) : done())); server = undefined; });

/** A mock receiver on localhost: answers with the next status from `statuses` (then 200) and records each request. */
async function receiver(statuses: Array<number | { status: number; headers: Record<string, string> }> = []): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      const next = statuses.shift() ?? 200;
      const { status, headers } = typeof next === "number" ? { status: next, headers: {} } : next;
      res.writeHead(status, headers); res.end("ok");
    });
  });
  await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}/hook`, received };
}

const secret = "a".repeat(64);
const envelope = buildWebhookEnvelope("finding.created", { finding: { fingerprint: "fp-1" } });

describe("deliverWebhook", () => {
  it("delivers a signed event the receiver can verify", async () => {
    const { url, received } = await receiver();
    const outcome = await deliverWebhook({ url, secret }, envelope);
    expect(outcome).toMatchObject({ ok: true, attempts: [{ status: 200 }] });
    const [request] = received;
    expect(request!.headers["content-type"]).toBe("application/json");
    expect(request!.headers["x-0-event"]).toBe("finding.created");
    expect(request!.headers["x-0-delivery"]).toBe(envelope.id);
    expect(JSON.parse(request!.body)).toEqual(envelope);
    expect(verifyWebhookSignature({ secret, body: request!.body, signature: request!.headers["x-0-signature-256"] as string, timestamp: request!.headers["x-0-timestamp"] as string })).toBe(true);
    expect(verifyWebhookSignature({ secret: "b".repeat(64), body: request!.body, signature: request!.headers["x-0-signature-256"] as string, timestamp: request!.headers["x-0-timestamp"] as string })).toBe(false);
  });

  it("retries a 5xx and a 429 with backoff, keeping the delivery id and body", async () => {
    const { url, received } = await receiver([503, { status: 429, headers: { "retry-after": "7" } }]);
    const waits: number[] = [];
    const outcome = await deliverWebhook({ url, secret }, envelope, { sleep: async ms => { waits.push(ms); }, random: () => 0 });
    expect(outcome.ok).toBe(true);
    expect(outcome.attempts.map(a => a.status)).toEqual([503, 429, 200]);
    expect(waits).toEqual([1000, 7000]);
    expect(new Set(received.map(r => r.headers["x-0-delivery"])).size).toBe(1);
    expect(new Set(received.map(r => r.body)).size).toBe(1);
    for (const r of received) expect(verifyWebhookSignature({ secret, body: r.body, signature: r.headers["x-0-signature-256"] as string, timestamp: r.headers["x-0-timestamp"] as string })).toBe(true);
  });

  it("gives up after the last try, and does not retry a 4xx or a redirect", async () => {
    const failing = await receiver([500, 500, 500, 500, 500]);
    const waits: number[] = [];
    const out = await deliverWebhook({ url: failing.url, secret, attempts: 3 }, envelope, { sleep: async ms => { waits.push(ms); }, random: () => 0 });
    expect(out).toMatchObject({ ok: false });
    expect(out.attempts).toHaveLength(3);
    expect(waits).toEqual([1000, 4000]);
    await new Promise<void>(done => server!.close(() => done()));

    const refused = await receiver([400]);
    expect((await deliverWebhook({ url: refused.url, secret }, envelope, { sleep: async () => {} })).attempts).toHaveLength(1);
    await new Promise<void>(done => server!.close(() => done()));

    const moved = await receiver([{ status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } }]);
    const redirected = await deliverWebhook({ url: moved.url, secret }, envelope, { sleep: async () => {} });
    expect(redirected).toMatchObject({ ok: false, attempts: [{ status: 302 }] });
    expect(moved.received).toHaveLength(1);
  });

  it("retries network errors", async () => {
    let calls = 0;
    const fetch = (async () => { calls++; if (calls < 3) throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }); return new Response(null, { status: 204 }); }) as typeof globalThis.fetch;
    const out = await deliverWebhook({ url: "https://hooks.example.test/x", secret }, envelope, { fetch, sleep: async () => {} });
    expect(out.ok).toBe(true);
    expect(out.attempts.map(a => a.error ?? a.status)).toEqual(["fetch failed: ECONNREFUSED", "fetch failed: ECONNREFUSED", 204]);
  });
});

describe("endpoint URLs", () => {
  it("allows https anywhere and plain http only to this machine", () => {
    expect(webhookUrlProblem("https://siem.example.com/hook")).toBeUndefined();
    expect(webhookUrlProblem("http://localhost:9000/hook")).toBeUndefined();
    expect(webhookUrlProblem("http://siem.example.com/hook")).toMatch(/https/);
    expect(webhookUrlProblem("ftp://x")).toMatch(/http or https/);
    expect(webhookUrlProblem("https://u:p@x.example.com")).toMatch(/user name/);
    expect(webhookUrlProblem("nope")).toMatch(/not a URL/);
  });
  it("hides the query string when shown", () => {
    expect(displayUrl("https://x.example.com/a?token=secret")).toBe("https://x.example.com/a?…");
  });
  it("backs off 1, 4, 16 seconds and caps at a minute", () => {
    expect([2, 3, 4, 5, 9].map(n => backoffMs(n, () => 0))).toEqual([1000, 4000, 16000, 60000, 60000]);
  });
});
