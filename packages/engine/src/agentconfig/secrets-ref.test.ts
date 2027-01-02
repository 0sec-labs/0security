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

describe("agent-config credential checks for identifiers", () => {
  const secretKeys = (env: Record<string, string>) => scanMcp(
    ".mcp.json",
    JSON.stringify({ mcpServers: { s: { command: "srv", env } } }),
    [{ name: "s", command: ["srv"], env, headers: {} }],
    {},
  ).filter((f) => f.ruleId === "agent-config/mcp-secret").map((f) => f.snippet.split(" = ")[0]);
  const uuid = "3f9be2c1-8d4a-4e7b-9c05-a1d2e3f4b5c6";

  it("does not report an identifier for looking random", () => {
    // From a real .cursor/mcp.json: organization and environment IDs written as UUIDs.
    expect(secretKeys({ GRAPHLIT_ORGANIZATION_ID: uuid, GRAPHLIT_ENVIRONMENT_ID: uuid, APP_IDS: uuid, voiceId: "9xKq2Lm7Pz4Rt8Vw3Nb6" })).toEqual([]);
  });

  it("still reports a provider key under an identifier name, and a random value under any other name", () => {
    expect(secretKeys({ ORG_ID: FIXTURE_TOKEN })).toEqual(["env.ORG_ID"]);
    expect(secretKeys({ API_KEY_ID: uuid, CLIENT_SECRET_ID: uuid, SESSION_ID: uuid, sessionId: uuid, PAID: uuid, VIDEO_IDEA: uuid })).toEqual(["env.API_KEY_ID", "env.CLIENT_SECRET_ID", "env.SESSION_ID", "env.sessionId", "env.PAID", "env.VIDEO_IDEA"]);
  });
});
