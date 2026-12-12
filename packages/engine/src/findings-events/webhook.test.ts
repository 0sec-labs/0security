import { describe, expect, it } from "vitest";
import type { Finding } from "../shared/types.js";
import { buildWebhookEnvelope, findingWebhookData, isWebhookEventType, signWebhookBody, verifyWebhookSignature, WEBHOOK_EVENT_SCHEMA_ID } from "./webhook.js";

const finding: Finding = {
  id: "f-1", templateId: "semgrep/js.sql-injection", title: "SQL injection", description: "User input reaches a query.",
  severity: "high", category: "injection", status: "verified", evidence: { request: "GET /", response: "500" }, fingerprint: "fp-1", timestamp: 1,
} as Finding;

describe("webhook envelope", () => {
  it("wraps data with a schema, a unique id and the type", () => {
    const a = buildWebhookEnvelope("finding.created", { x: 1 });
    const b = buildWebhookEnvelope("finding.created", { x: 1 });
    expect(a).toMatchObject({ schema: WEBHOOK_EVENT_SCHEMA_ID, version: 1, type: "finding.created", data: { x: 1 } });
    expect(a.id).not.toBe(b.id);
    expect(buildWebhookEnvelope("redteam.regression", {}, { id: "e1", emittedAt: "2026-01-01T00:00:00.000Z" })).toMatchObject({ id: "e1", emittedAt: "2026-01-01T00:00:00.000Z" });
    expect(isWebhookEventType("finding.status_changed")).toBe(true);
    expect(isWebhookEventType("finding.deleted")).toBe(false);
  });

  it("builds finding data from a stored finding, with changes, comment and origin", () => {
    const data = findingWebhookData(finding, { changes: [{ field: "status", from: "open", to: "suppressed" }], comment: { author: "ana", text: "x".repeat(3000) }, actor: "ana", repo: "acme/api" });
    expect(data.finding).toMatchObject({ fingerprint: "fp-1", severity: "high", status: "open", ruleId: "js.sql-injection", tool: "semgrep", repo: "acme/api" });
    expect(data.changes).toEqual([{ field: "status", from: "open", to: "suppressed" }]);
    expect(data.comment!.text).toHaveLength(2000);
    expect(findingWebhookData(finding)).toEqual({ finding: expect.any(Object) });
  });
});

describe("webhook signature", () => {
  const secret = "s3cret";
  const body = JSON.stringify({ hello: "world" });
  const now = 1_800_000_000_000;
  const timestamp = String(now / 1000);

  it("verifies what it signs", () => {
    const signature = signWebhookBody(secret, timestamp, body);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature({ secret, body, signature, timestamp, nowMs: now })).toBe(true);
    expect(verifyWebhookSignature({ secret, body: Buffer.from(body), signature, timestamp, nowMs: now })).toBe(true);
  });

  it("refuses another secret, a changed body, a moved timestamp, an old delivery and malformed headers", () => {
    const signature = signWebhookBody(secret, timestamp, body);
    expect(verifyWebhookSignature({ secret: "other", body, signature, timestamp, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body: `${body} `, signature, timestamp, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signature, timestamp: String(Number(timestamp) + 1), nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signature, timestamp, nowMs: now + 301_000 })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signature: undefined, timestamp, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signature: "sha256=zz", timestamp, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signature, timestamp: "abc", nowMs: now })).toBe(false);
  });
});
