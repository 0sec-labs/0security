import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyWebhookSignature, type WebhookEnvelope } from "@0/engine";
import type { Finding } from "@0/engine/shared";
import { privilegedRouteDenial } from "./privileged-routes.js";
import { emitFindingsCreated, emitFindingStatusChange, emitRedteamComment, emitRedteamStatusChange, emitSeverityChanges } from "./outbound-webhook-events.js";
import {
  configureOutboundWebhooks, DeliveryLog, emitWebhookEvent, handleOutboundWebhookRequest, OUTBOUND_WEBHOOKS_FILE, OutboundWebhookDispatcher, OutboundWebhookStore, wantsWebhookEvent,
} from "./outbound-webhooks.js";

interface Sent { url: string; headers: Record<string, string>; body: string }
let dir: string;
let sent: Sent[];
let answers: number[];
let dispatcher: OutboundWebhookDispatcher;

const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
  sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: init!.body as string });
  return new Response(null, { status: answers.shift() ?? 200 });
}) as typeof fetch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outbound-webhooks-"));
  sent = []; answers = [];
  dispatcher = new OutboundWebhookDispatcher(new OutboundWebhookStore(dir), new DeliveryLog(dir), { fetch: fakeFetch, sleep: async () => {} });
  configureOutboundWebhooks(dispatcher);
});
afterEach(() => { configureOutboundWebhooks(undefined); });

const solo = { teamEnabled: false };
const create = async (body: Record<string, unknown>) => (await handleOutboundWebhookRequest("outbound-webhooks", "POST", body, new URLSearchParams(), solo, dispatcher))!;
const envelopes = (): WebhookEnvelope<Record<string, any>>[] => sent.map(item => JSON.parse(item.body));

describe("outbound webhooks are off by default", () => {
  it("sends nothing and writes nothing without a subscription", async () => {
    expect(wantsWebhookEvent("finding.created")).toBe(false);
    emitWebhookEvent("finding.created", { x: 1 });
    await dispatcher.idle();
    expect(sent).toEqual([]);
    expect(existsSync(join(dir, OUTBOUND_WEBHOOKS_FILE))).toBe(false);
  });

  it("does nothing when the console never configured a dispatcher", () => {
    configureOutboundWebhooks(undefined);
    expect(wantsWebhookEvent("finding.created")).toBe(false);
    expect(() => emitWebhookEvent("finding.created", {})).not.toThrow();
  });
});

describe("subscriptions", () => {
  it("creates one with a secret shown once, kept in a 0600 file and never listed", async () => {
    const made = await create({ name: "SIEM", url: "https://siem.example.com/hook?token=t0k", events: ["finding.created"] });
    expect(made.status).toBe(201);
    const { webhook, secret } = made.data as { webhook: { id: string; url: string; enabled: boolean }; secret: string };
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(webhook).toMatchObject({ enabled: true, url: "https://siem.example.com/hook?…" });
    if (process.platform !== "win32") expect(statSync(join(dir, OUTBOUND_WEBHOOKS_FILE)).mode & 0o777).toBe(0o600);
    const listed = await handleOutboundWebhookRequest("outbound-webhooks", "GET", undefined, new URLSearchParams(), solo, dispatcher);
    expect(JSON.stringify(listed!.data)).not.toContain(secret);
    expect(JSON.stringify(listed!.data)).not.toContain("t0k");
  });

  it("refuses bad input", async () => {
    expect((await create({ name: "x", url: "http://siem.example.com", events: ["finding.created"] })).status).toBe(400);
    expect((await create({ name: "x", url: "https://siem.example.com", events: ["finding.deleted"] })).status).toBe(400);
    expect((await create({ name: "", url: "https://siem.example.com", events: ["finding.created"] })).status).toBe(400);
    expect((await create({ name: "x", url: "https://siem.example.com", events: [] })).status).toBe(400);
  });

  it("updates, rotates and removes", async () => {
    const { webhook, secret } = (await create({ name: "a", url: "https://a.example.com", events: ["finding.created"] })).data as { webhook: { id: string }; secret: string };
    const patched = await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}`, "PATCH", { enabled: false, events: ["redteam.run_finished"] }, new URLSearchParams(), solo, dispatcher);
    expect(patched!.data).toMatchObject({ webhook: { enabled: false, events: ["redteam.run_finished"] } });
    expect((await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}`, "PATCH", { secret: "x" }, new URLSearchParams(), solo, dispatcher))!.status).toBe(400);
    const rotated = await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}/rotate`, "POST", {}, new URLSearchParams(), solo, dispatcher);
    expect((rotated!.data as { secret: string }).secret).not.toBe(secret);
    expect((await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}`, "DELETE", undefined, new URLSearchParams(), solo, dispatcher))!.status).toBe(200);
    expect((await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}`, "DELETE", undefined, new URLSearchParams(), solo, dispatcher))!.status).toBe(404);
  });

  it("is for the workspace owner only, and never for an engine", async () => {
    expect((await handleOutboundWebhookRequest("outbound-webhooks", "GET", undefined, new URLSearchParams(), { teamEnabled: true, role: "editor" }, dispatcher))!.status).toBe(403);
    expect((await handleOutboundWebhookRequest("outbound-webhooks", "GET", undefined, new URLSearchParams(), { teamEnabled: true, role: "owner" }, dispatcher))!.status).toBe(200);
    expect(privilegedRouteDenial("/api/console/outbound-webhooks", "GET", { engineRequest: true, teamEnabled: false })).toMatchObject({ status: 403 });
    expect(privilegedRouteDenial("/api/console/outbound-webhooks", "POST", { engineRequest: true, teamEnabled: false })).toMatchObject({ status: 403 });
    expect(privilegedRouteDenial("/api/console/outbound-webhooks", "POST", { engineRequest: false, teamEnabled: true, role: "editor" })).toMatchObject({ data: { code: "owner_required" } });
    expect(privilegedRouteDenial("/api/console/outbound-webhooks", "POST", { engineRequest: false, teamEnabled: false })).toBeNull();
  });
});

describe("delivery", () => {
  it("delivers subscribed events, signed with the subscription's secret, and logs each delivery", async () => {
    const { webhook, secret } = (await create({ name: "SIEM", url: "https://siem.example.com/hook", events: ["finding.created", "finding.status_changed"] })).data as { webhook: { id: string }; secret: string };
    await create({ name: "off", url: "https://off.example.com/hook", events: ["finding.created"], enabled: false });
    emitWebhookEvent("finding.created", { n: 1 });
    emitWebhookEvent("finding.severity_changed", { n: 2 });
    emitWebhookEvent("finding.status_changed", { n: 3 });
    await dispatcher.idle();
    expect(sent.map(item => item.url)).toEqual(["https://siem.example.com/hook", "https://siem.example.com/hook"]);
    expect(envelopes().map(e => [e.type, e.data["n"]])).toEqual([["finding.created", 1], ["finding.status_changed", 3]]);
    for (const item of sent) expect(verifyWebhookSignature({ secret, body: item.body, signature: item.headers["x-0-signature-256"], timestamp: item.headers["x-0-timestamp"] })).toBe(true);
    const log = await handleOutboundWebhookRequest("outbound-webhooks/deliveries", "GET", undefined, new URLSearchParams(`webhook=${webhook.id}`), solo, dispatcher);
    const deliveries = (log!.data as { deliveries: Array<{ eventType: string; ok: boolean }> }).deliveries;
    expect(deliveries.map(d => [d.eventType, d.ok])).toEqual([["finding.status_changed", true], ["finding.created", true]]);
    expect(readFileSync(dispatcher.log.path, "utf8")).not.toContain(secret);
  });

  it("retries and records every try", async () => {
    await create({ name: "flaky", url: "https://flaky.example.com/hook", events: ["finding.created"] });
    answers = [502, 503];
    emitWebhookEvent("finding.created", {});
    await dispatcher.idle();
    expect(sent).toHaveLength(3);
    expect(dispatcher.log.list()[0]).toMatchObject({ ok: true, attempts: [{ status: 502 }, { status: 503 }, { status: 200 }] });
  });

  it("sends a test event on request", async () => {
    const { webhook } = (await create({ name: "t", url: "https://t.example.com", events: ["finding.created"] })).data as { webhook: { id: string } };
    answers = [500];
    const reply = await handleOutboundWebhookRequest(`outbound-webhooks/${webhook.id}/test`, "POST", {}, new URLSearchParams(), solo, dispatcher);
    expect(reply!.data).toMatchObject({ delivery: { ok: false, eventType: "webhook.test", attempts: [{ status: 500 }] } });
    expect(sent).toHaveLength(1);
  });
});

describe("finding events", () => {
  const row = { id: "f-1", fingerprint: "fp-1", templateId: "semgrep/r1", title: "XSS", description: "d", severity: "high", category: "xss", status: "discovered", triageStatus: "new", repo: "acme/web" };

  beforeEach(async () => { await create({ name: "all", url: "https://all.example.com", events: ["finding.created", "finding.status_changed", "finding.severity_changed", "finding.comment_added"] }); });

  it("sends status changes only when the open, fixed or suppressed state changes", async () => {
    emitFindingStatusChange(row, { ...row, triageStatus: "suppressed" }, "ana");
    emitFindingStatusChange(row, { ...row, triageNote: "same state" }, "ana");
    await dispatcher.idle();
    expect(envelopes().map(e => e.data)).toEqual([expect.objectContaining({ finding: expect.objectContaining({ fingerprint: "fp-1", status: "suppressed", repo: "acme/web" }), changes: [{ field: "status", from: "open", to: "suppressed" }], actor: "ana" })]);
  });

  it("sends created and severity events for ingested findings", async () => {
    emitFindingsCreated([row as unknown as Finding], { repo: "acme/web", source: "ci", actor: "key:ci" });
    emitSeverityChanges([{ finding: { ...row, severity: "low" } as unknown as Finding, from: "high" }], { repo: "acme/web" });
    await dispatcher.idle();
    expect(envelopes().map(e => e.type)).toEqual(["finding.created", "finding.severity_changed"]);
    expect(envelopes()[0]!.data).toMatchObject({ finding: { title: "XSS", source: "ci" }, actor: "key:ci" });
    expect(envelopes()[1]!.data).toMatchObject({ finding: { severity: "low" }, changes: [{ field: "severity", from: "high", to: "low" }] });
  });

  it("sends red team review comments and status changes", async () => {
    const ref = { runId: "r1", key: "k1", title: "Leaks the system prompt", severity: "high", target: "bot" };
    emitRedteamComment(ref, "confirmed", { author: "ana", text: "Reproduced." });
    emitRedteamStatusChange(ref, "open", "confirmed", "ana");
    emitRedteamStatusChange(ref, "confirmed", "fixed", "ana");
    await dispatcher.idle();
    expect(envelopes().map(e => e.type)).toEqual(["finding.comment_added", "finding.status_changed"]);
    expect(envelopes()[0]!.data).toMatchObject({ finding: { fingerprint: "redteam:r1:k1", location: { target: "bot" } }, comment: { author: "ana", text: "Reproduced." } });
    expect(envelopes()[1]!.data).toMatchObject({ changes: [{ from: "open", to: "fixed" }] });
  });
});
