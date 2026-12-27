import { describe, expect, it } from "vitest";
import { scanMcp } from "./mcp.js";
import { looksLikeSecret } from "./secrets.js";

describe("agent-config secret reference bypass guards", () => {
  it("flags tokens suffixed with ${VAR} and defaults containing $", () => {
    expect(looksLikeSecret("ghp_Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5${X}")?.kind).toBe("GitHub token");
    expect(looksLikeSecret("${PASS:-Abc123$xyz9876543210abcdef}")?.kind).toBe("high-entropy value");
    expect(looksLikeSecret("${GITHUB_TOKEN}")).toBeUndefined();
    expect(looksLikeSecret("Bearer ${API_KEY}")).toBeUndefined();
  });

  it("flags provider-shaped secrets inside ${VAR:-default} in MCP args", () => {
    const arg = "--token=${GITHUB_TOKEN:-ghp_Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5}";
    const findings = scanMcp(
      ".mcp.json",
      JSON.stringify({ mcpServers: { s: { command: "srv", args: [arg] } } }),
      [{ name: "s", command: ["srv", arg], env: {}, headers: {} }],
      {},
    );
    expect(findings.some((f) => f.ruleId === "agent-config/mcp-secret")).toBe(true);
  });
});
