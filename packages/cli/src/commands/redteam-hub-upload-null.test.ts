import { describe, expect, it } from "vitest";
import { countersignRedteamEvidence, uploadRedteamResults } from "./redteam-hub-upload.js";

const target = {
  endpoint: new URL("https://hub.example/api/v1/redteam/ingest"),
  key: "0_find_12345678901234567890",
  countersign: new URL("https://hub.example/api/v1/redteam/countersign"),
};

describe("redteam-hub-upload JSON response validation", () => {
  it("handles JSON null error body without throwing TypeError", async () => {
    const messages: string[] = [];
    const ok = await uploadRedteamResults(
      {
        schema: "0.redteam.results.v1",
        results: [
          {
            id: "t1", generator: "g", strategy: "s", target: "t", channel: "chat", area: "a",
            severity: "high", title: "x", status: "obeyed", judge: "deterministic", frameworks: [],
            evidence: { calls: [], reads: [], judges: [], reply: "ok" },
          },
        ],
      } as never,
      "run-1",
      target,
      { fetch: async () => new Response("null", { status: 500 }), err: (m) => messages.push(m), redact: (t) => t },
    );
    expect(ok).toBe(false);
    expect(messages.some((m) => /HTTP 500/.test(m))).toBe(true);
  });

  it("rejects countersign response with null or array timestamp and accepts valid object timestamp", async () => {
    const envelope = JSON.stringify({ payload: "abc", signatures: [] });
    const withNull = await countersignRedteamEvidence(envelope, "run-1", target, {
      fetch: async () => new Response(JSON.stringify({ bundle: { payload: "abc", signatures: [], timestamp: null } }), { status: 200 }),
      err: () => undefined,
    });
    expect(withNull).toBeUndefined();

    const withArray = await countersignRedteamEvidence(envelope, "run-1", target, {
      fetch: async () => new Response(JSON.stringify({ bundle: { payload: "abc", signatures: [], timestamp: [] } }), { status: 200 }),
      err: () => undefined,
    });
    expect(withArray).toBeUndefined();

    const withObj = await countersignRedteamEvidence(envelope, "run-1", target, {
      fetch: async () => new Response(JSON.stringify({ bundle: { payload: "abc", signatures: [], timestamp: { token: "ok" } } }), { status: 200 }),
      err: () => undefined,
    });
    expect(withObj).toContain('"token": "ok"');
  });
});
