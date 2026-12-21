import { describe, expect, it } from "vitest";
import { listRecentTraces } from "./score-pull.js";

describe("listRecentTraces latency overflow guard", () => {
  it("falls back to 0n when latency * 1000 overflows to Infinity and converts normal latencies", async () => {
    const endpoint = {
      kind: "langfuse" as const,
      baseUrl: "https://lf.example",
      headers: {},
      secrets: [],
      timeoutMs: 5_000,
      maxSpans: 100,
    };
    const fetch = async (url: string) => {
      if (url.includes("/api/public/observations")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: [
            { id: "inf", timestamp: "2026-12-20T00:00:00.000Z", latency: 1e308 },
            { id: "ok", timestamp: "2026-12-20T00:00:00.000Z", latency: 1.5 },
          ],
        }),
        { status: 200 },
      );
    };
    const out = await listRecentTraces(endpoint, { now: new Date(), lookbackMinutes: 60, limit: 10, fetch });
    expect(out.spans).toHaveLength(2);
    expect(out.spans[0]!.endTimeUnixNano).toBe(out.spans[0]!.startTimeUnixNano);
    expect(BigInt(out.spans[1]!.endTimeUnixNano) - BigInt(out.spans[1]!.startTimeUnixNano)).toBe(1_500_000_000n);
  });
});
