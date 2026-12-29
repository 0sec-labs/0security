import { describe, expect, it } from "vitest";
import { scanMcp } from "./mcp.js";
import { looksLikeSecret } from "./secrets.js";

const FIXTURE_TOKEN = "ghp_Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5";

describe("agent-config credential checks for environment references", () => {
  it("flags tokens suffixed with ${VAR} and defaults containing $", () => {
    expect(looksLikeSecret(`${FIXTURE_TOKEN}\${X}`)?.kind).toBe("GitHub token");
    expect(looksLikeSecret("${PASS:-Abc123$xyz9876543210abcdef}")?.kind).toBe("high-entropy value");
    expect(looksLikeSecret("${GITHUB_TOKEN}")).toBeUndefined();
    expect(looksLikeSecret("Bearer ${API_KEY}")).toBeUndefined();
  });

  it("checks separate and nested defaults and only returns a redacted description", () => {
    const value = `\${EMPTY:-}\${MAIN:-\${BACKUP:-${FIXTURE_TOKEN}}}`;
    expect(looksLikeSecret(value)).toEqual({ kind: "GitHub token", redacted: `ghp_... (${FIXTURE_TOKEN.length} characters)` });
    expect(looksLikeSecret("${MAIN:-${BACKUP}}")).toBeUndefined();
  });

  it("flags provider-shaped secrets inside ${VAR:-default} in MCP args", () => {
    const arg = `--token=\${GITHUB_TOKEN:-${FIXTURE_TOKEN}}`;
    const findings = scanMcp(
      ".mcp.json",
      JSON.stringify({ mcpServers: { s: { command: "srv", args: [arg] } } }),
      [{ name: "s", command: ["srv", arg], env: {}, headers: {} }],
      {},
    );
    expect(findings.some((f) => f.ruleId === "agent-config/mcp-secret")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(FIXTURE_TOKEN);
  });
});
