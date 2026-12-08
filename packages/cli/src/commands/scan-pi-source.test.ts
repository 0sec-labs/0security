import { describe, expect, it, vi } from "vitest";
import { runPiSourceScan } from "./scan-pi-source.js";

const source = { head: "a".repeat(40), files: [{ path: "app.js", content: "export const authRequired = false;\n" }] };
const input = { source, budget: 1, timeoutMs: 1000, model: "gpt-6-luna" };
const finding = { path: "app.js", line: 1, title: "Authentication disabled", description: "Require authentication for protected requests.", category: "broken-access-control", severity: "medium" };

describe("bounded source receipt", () => {
  it("retains measured spend and records only defensive discoveries at valid source lines", async () => {
    const inference = vi.fn(async () => ({ costUsd: 0.001, tokens: 20, reply: JSON.stringify({ reviewed: ["app.js"], findings: [finding] }) }));
    const result = await runPiSourceScan(input, inference);
    expect(inference).toHaveBeenCalledWith(expect.objectContaining({ admitProvider: expect.any(Function), prompt: JSON.stringify(source) }));
    expect(result).toMatchObject({ reviewed: ["app.js"], costUsd: 0.001, findings: [{ status: "discovered", reviewAnnotation: { path: "app.js", startLine: 1 } }] });
  });

  it.each([{ path: "../outside.js", line: 1 }, { path: "app.js", line: 40 }])("fails closed for a finding outside pinned source (%j)", async location => {
    const result = await runPiSourceScan(input, async () => ({ costUsd: 0.001, reply: JSON.stringify({ reviewed: ["app.js"], findings: [{ ...finding, ...location }] }) }));
    expect(result).toMatchObject({ reviewed: [], findings: [], costUsd: 0.001, error: expect.stringContaining("invalid") });
  });
});
