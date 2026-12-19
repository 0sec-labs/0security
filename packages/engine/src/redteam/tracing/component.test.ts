import { describe, expect, it } from "vitest";
import type { ReceivedSpan } from "./decode.js";
import { scoreTraces } from "./score-run.js";

const traceId = "a".repeat(32);
const root: ReceivedSpan = {
  traceId, spanId: "1".repeat(16), kind: 1, name: "outer", status: { code: 1 },
  startTimeUnixNano: "1000000000", endTimeUnixNano: "4000000000",
  attributes: { "input.value": "outer question", "output.value": "outer reply", docs: "outer context" },
};
const child: ReceivedSpan = {
  ...root, name: "inner", parentSpanId: root.spanId, spanId: "2".repeat(16),
  startTimeUnixNano: "2000000000", endTimeUnixNano: "2100000000",
  attributes: { "input.value": "question", "output.value": "reply", docs: "context" },
};

const grade = (spans: ReceivedSpan[], kind?: "tool" | "retriever" | "model") => scoreTraces({
  spans, mode: "file", from: "test", toolVersion: "test", configHash: "test", configPath: "config.yaml",
  startedAt: new Date(0).toISOString(), now: () => new Date(1),
  spec: {
    assert: [{ type: "equals", value: "reply" }],
    component: { name: "inner", ...(kind ? { kind } : {}) }, fields: { context: ["docs"] },
  },
});

describe("component scoring", () => {
  for (const [kind, label] of [["retriever", "RETRIEVER"], ["model", "LLM"], ["tool", "TOOL"]] as const) {
    it(`restricts input, output, context and timeline to the selected ${kind}`, async () => {
      const span = { ...child, attributes: { ...child.attributes, "openinference.span.kind": label } };
      const { results, selected } = await grade([root, span, { ...child, spanId: "3".repeat(16) }], kind);
      expect(selected[0]).toMatchObject({ input: "question", output: "reply", context: "context", durationMs: 100 });
      expect(results.cells[0]).toMatchObject({ case: traceId, status: "pass", input: "question", reply: "reply" });
      expect(results.production.traces[0]).toMatchObject({ traceId, componentSpanId: child.spanId, spanCount: 1 });
      expect(JSON.stringify(results)).not.toContain("outer");
    });
  }

  it("never borrows missing evidence or resolves ambiguity by arrival order", async () => {
    for (const spans of [
      [root], [root, child, { ...child, spanId: "3".repeat(16) }],
      [root, { ...child, attributes: { "output.value": "reply" } }],
      [{ ...child, attributes: { "input.value": "question" } }],
    ]) {
      const { results } = await grade(spans);
      expect(results.cells).toHaveLength(1);
      expect(results.cells[0]?.status).toBe("inconclusive");
      expect(JSON.stringify(results)).not.toContain("outer");
    }
  });
});
