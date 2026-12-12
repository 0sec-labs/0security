import { describe, expect, it } from "vitest";
import { deliveriesPath, deliverySummary, webhookFormProblem, webhookPath } from "./webhooks-model";

describe("webhooks model", () => {
  it("builds the API paths", () => {
    expect(webhookPath("a b", "test")).toBe("/api/console/outbound-webhooks/a%20b/test");
    expect(deliveriesPath("x")).toBe("/api/console/outbound-webhooks/deliveries?webhook=x&limit=10");
  });
  it("summarises a delivery", () => {
    expect(deliverySummary({ id: "1", webhookId: "w", webhookName: "n", url: "u", eventId: "e", eventType: "finding.created", ok: true, attempts: [{ at: "", status: 503, durationMs: 1 }, { at: "", status: 200, durationMs: 1 }], finishedAt: "" })).toBe("Finding created delivered (HTTP 200) after 2 tries");
    expect(deliverySummary({ id: "1", webhookId: "w", webhookName: "n", url: "u", eventId: "e", eventType: "webhook.test", ok: false, attempts: [{ at: "", error: "timed out", durationMs: 1 }], finishedAt: "" })).toBe("Test event failed: timed out");
  });
  it("checks the form like the server", () => {
    expect(webhookFormProblem({ name: "", url: "https://x.example.com", events: ["finding.created"] })).toMatch(/name/);
    expect(webhookFormProblem({ name: "a", url: "http://x.example.com", events: ["finding.created"] })).toMatch(/https/);
    expect(webhookFormProblem({ name: "a", url: "http://localhost:8080/h", events: ["finding.created"] })).toBeNull();
    expect(webhookFormProblem({ name: "a", url: "https://u:p@x.example.com", events: ["finding.created"] })).toMatch(/password/);
    expect(webhookFormProblem({ name: "a", url: "https://x.example.com", events: [] })).toMatch(/event/);
  });
});
