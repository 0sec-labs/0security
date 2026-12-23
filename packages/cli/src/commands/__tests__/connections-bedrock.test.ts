import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConsoleClient, ConsoleResult } from "../../console-attach-client.js";
import { runConnectionsAdd, runConnectionsList, runConnectionsTest } from "../connections.js";
import { bedrockCredentialSources, bedrockSetupLines, classifyBedrockFailure, isBedrockProviderId } from "../../state/bedrock-connection.js";

function harness(handler: (method: string, path: string, body?: unknown) => ConsoleResult, env: Record<string, string> = {}) {
  const out: string[] = []; const err: string[] = []; const codes: number[] = []; const calls: { method: string; path: string; body?: unknown }[] = [];
  const client: ConsoleClient = { mode: "attached", dispose: async () => {}, request: async (method, path, body) => { calls.push({ method, path, body }); return handler(method, path, body); } };
  return { out, err, codes, calls, deps: { client, env, out: (l: string) => out.push(l), err: (l: string) => err.push(l), setExitCode: (c: number) => codes.push(c) } };
}
const last = (codes: number[]) => codes[codes.length - 1];
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const bedrockRow = (configuration: Record<string, unknown> = {}) => ({ id: "bedrock", label: "Amazon Bedrock", configured: true, source: "aws-credential-chain", diagnostics: { valid: true, reason: null }, configuration });

beforeEach(() => { process.exitCode = 0; });
afterEach(() => { process.exitCode = 0; });

describe("Bedrock provider ids", () => {
  it("accepts the three spellings", () => {
    for (const id of ["bedrock", "amazon-bedrock", "aws-bedrock", "Bedrock"]) expect(isBedrockProviderId(id)).toBe(true);
    expect(isBedrockProviderId("anthropic")).toBe(false);
  });
});

describe("models connect bedrock", () => {
  for (const id of ["bedrock", "amazon-bedrock", "aws-bedrock"]) {
    it(`${id} explains the credential chain instead of asking for an API key`, async () => {
      const h = harness(() => ({ status: 200, data: { providers: [bedrockRow({ credentialSources: [] })] } }));
      await runConnectionsAdd(id, {}, h.deps);
      expect(last(h.codes)).toBe(0);
      const text = h.out.join("\n");
      expect(text).toContain("takes no API key");
      expect(text).toContain("ZERO_SELECTED_PROVIDER=bedrock");
      expect(text).toContain("--region");
      expect(text).toContain("docs/models.md#amazon-bedrock");
      expect(text).toContain("Not verified yet");
      expect(h.err.join("\n")).not.toContain("--key-env");
      expect(h.calls.map(c => c.method)).toEqual(["GET"]);
    });
  }

  it("saves region, profile and model without any credential and says which sources are present", async () => {
    const h = harness((_m, _p, body) => ({ status: 200, data: { providers: [bedrockRow({ region: "eu-central-1", model: "eu.anthropic.example-v1:0", profile: "audit", credentialSources: ['profile "audit" (AWS_PROFILE)'], selected: true })], echoed: body } }));
    await runConnectionsAdd("bedrock", { region: "eu-central-1", profile: "audit", model: "eu.anthropic.example-v1:0" }, h.deps);
    expect(last(h.codes)).toBe(0);
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/console/connections", body: { providerId: "bedrock", action: "configure", region: "eu-central-1", profile: "audit", model: "eu.anthropic.example-v1:0" } });
    expect(JSON.stringify(h.calls[0]!.body)).not.toMatch(/apiKey|secret/i);
    const text = h.out.join("\n");
    expect(text).toContain("Saved Bedrock settings");
    expect(text).toContain('profile "audit"');
    expect(text).toContain("Selected:    yes");
  });

  it("rejects an invalid region or a secret-shaped profile offline, before any request", async () => {
    const region = harness(() => ({ status: 200, data: {} }));
    await runConnectionsAdd("bedrock", { region: "Europe" }, region.deps);
    expect(last(region.codes)).toBe(2);
    expect(region.err.join("\n")).toContain("not an AWS region");
    expect(region.calls).toHaveLength(0);
    const profile = harness(() => ({ status: 200, data: {} }));
    await runConnectionsAdd("bedrock", { profile: SECRET }, profile.deps);
    expect(last(profile.codes)).toBe(2);
    expect(profile.err.join("\n")).not.toContain(SECRET);
    expect(profile.calls).toHaveLength(0);
  });

  it("refuses --key-env and --stdin with a Bedrock-specific message", async () => {
    const h = harness(() => ({ status: 200, data: {} }));
    await runConnectionsAdd("bedrock", { keyEnv: "AWS_SECRET_ACCESS_KEY" }, h.deps);
    expect(last(h.codes)).toBe(2);
    expect(h.err.join("\n")).toContain("takes no API key");
    expect(h.calls).toHaveLength(0);
  });

  it("keeps --region and --profile for Bedrock only", async () => {
    const h = harness(() => ({ status: 200, data: {} }));
    await runConnectionsAdd("openai", { region: "eu-central-1", keyEnv: "K" }, { ...h.deps, env: { K: "sk-test" } });
    expect(last(h.codes)).toBe(2);
    expect(h.err.join("\n")).toContain("Amazon Bedrock only");
  });

  it("never prints credential values from the environment", async () => {
    const h = harness(() => ({ status: 200, data: { providers: [bedrockRow({})] } }), { AWS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE12", AWS_SECRET_ACCESS_KEY: SECRET, AWS_SESSION_TOKEN: "session-token-value" });
    await runConnectionsAdd("bedrock", {}, h.deps);
    const text = h.out.join("\n");
    expect(text).toContain("environment keys with a session token");
    for (const value of ["AKIAEXAMPLEEXAMPLE12", SECRET, "session-token-value"]) expect(text).not.toContain(value);
  });

  it("lists a missing Bedrock credential as an instruction, not a bare missing_key", async () => {
    const h = harness(() => ({ status: 200, data: { providers: [{ ...bedrockRow(), configured: false, diagnostics: { valid: false, reason: "missing_key" } }], preference: null } }));
    await runConnectionsList({}, h.deps);
    expect(h.out.join("\n")).toContain("0security models connect bedrock");
    expect(h.out.join("\n")).not.toContain("missing_key");
  });
});

describe("models connect bedrock --test", () => {
  const result = (over: Record<string, unknown>) => ({ ok: false, region: "eu-central-1", model: "m", endpoint: "https://bedrock-runtime.eu-central-1.amazonaws.com", credentialSources: ["environment keys (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)"], kind: "unreachable", message: "x", ...over });

  it("asks the engine for one real request and reports success only when it succeeded", async () => {
    const h = harness(() => ({ status: 200, data: { test: result({ ok: true, kind: "ok", message: "ok" }) } }));
    await runConnectionsTest("amazon-bedrock", {}, h.deps);
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/api/console/connections", body: { providerId: "bedrock", action: "test" } });
    expect(last(h.codes)).toBe(0);
    expect(h.out.join("\n")).toContain("one real request");
    expect(h.out.join("\n")).not.toContain("models available");
  });

  it("fails with exit 1 and says AWS could not be reached", async () => {
    const h = harness(() => ({ status: 200, data: { test: result({ kind: "unreachable", message: "Could not reach AWS. No credential check happened." }) } }));
    await runConnectionsTest("bedrock", {}, h.deps);
    expect(last(h.codes)).toBe(1);
    expect(h.err.join("\n")).toContain("Could not reach AWS");
    expect(h.out.join("\n")).not.toContain("works");
  });

  it("prints JSON with ok=false on failure", async () => {
    const h = harness(() => ({ status: 200, data: { test: result({ kind: "access_denied", message: "denied" }) } }));
    await runConnectionsTest("bedrock", { json: true }, h.deps);
    expect(last(h.codes)).toBe(1);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ provider: "bedrock", ok: false, kind: "access_denied" });
  });
});

describe("bedrock-connection helpers", () => {
  it("names credential sources without reading values", () => {
    expect(bedrockCredentialSources({})).toEqual([]);
    expect(bedrockCredentialSources({ AWS_PROFILE: "audit", AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token", AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x" }))
      .toEqual(['profile "audit" (AWS_PROFILE)', "web identity (AWS_WEB_IDENTITY_TOKEN_FILE)", "container role (AWS_CONTAINER_CREDENTIALS_*)"]);
    expect(bedrockCredentialSources({ AWS_ACCESS_KEY_ID: "a" })).toEqual([]);
    expect(bedrockCredentialSources({ AWS_BEARER_TOKEN_BEDROCK: "t" })[0]).toContain("bearer token");
  });

  it("flags what is missing in the setup lines", () => {
    const text = bedrockSetupLines({ env: {} }).join("\n");
    expect(text).toContain("none found in the environment");
    expect(text).toContain("not set (falls back to us-east-1)");
    expect(text).toContain("set ZERO_SELECTED_PROVIDER=bedrock");
  });

  it("classifies real failures into one plain sentence and keeps the three states apart", () => {
    expect(classifyBedrockFailure("CredentialsProviderError: Could not load credentials from any providers").kind).toBe("no_credentials");
    expect(classifyBedrockFailure("ExpiredTokenException: The security token included in the request is expired").kind).toBe("expired");
    expect(classifyBedrockFailure("UnrecognizedClientException: The security token included in the request is invalid.").kind).toBe("access_denied");
    expect(classifyBedrockFailure("AccessDeniedException: User is not authorized to perform: bedrock:InvokeModel").summary).toContain("not allowed to invoke");
    expect(classifyBedrockFailure("ValidationException: The provided model identifier is invalid.").kind).toBe("model");
    expect(classifyBedrockFailure("getaddrinfo ENOTFOUND bedrock-runtime.eu-central-1.amazonaws.com").summary).toContain("Could not reach AWS");
    expect(classifyBedrockFailure("Protocol error").kind).toBe("unreachable");
    // A port that contains 429 is not throttling (this flaked the real-request test on main).
    expect(classifyBedrockFailure("read ECONNRESET 127.0.0.1:54291").kind).toBe("unreachable");
    expect(classifyBedrockFailure("socket hang up (connect 127.0.0.1:42900)").kind).toBe("unreachable");
    expect(classifyBedrockFailure("ThrottlingException: Rate exceeded").kind).toBe("throttled");
    expect(classifyBedrockFailure("HTTP 429 Too Many Requests").kind).toBe("throttled");
    expect(classifyBedrockFailure("status code 429").kind).toBe("throttled");
    expect(classifyBedrockFailure("something odd").kind).toBe("unknown");
  });
});
