import { describe, expect, it, vi } from "vitest";
import { validateConfig } from "../config/schema.js";
import { azureAuthFor, azureEndpointProblem, readAzureAuth } from "./azure-auth.js";

const SECRET_ENV = { AZURE_TENANT_ID: "tenant-1", AZURE_CLIENT_ID: "client-1", AZURE_CLIENT_SECRET: "synthetic-secret", AZURE_AUTHORITY_HOST: "https://login.example.test" };
const ENTRA = { entra: { tenantIdEnv: "AZURE_TENANT_ID", clientIdEnv: "AZURE_CLIENT_ID", clientSecretEnv: "AZURE_CLIENT_SECRET" } } as const;

/** A mock Entra token endpoint: each request gets a new token that lives `lifetime` seconds. */
function tokenEndpoint(lifetime = 3600) {
  let n = 0;
  return vi.fn<typeof fetch>(async () => { n++; return Response.json({ token_type: "Bearer", expires_in: lifetime, access_token: `entra-token-${n}` }); });
}

const parse = (target: string, judge = "llm") => {
  try { return validateConfig({ version: 1, purpose: "a support bot", targets: [JSON.parse(target)], judge: judge.startsWith("{") ? JSON.parse(judge) : judge }); } catch (error) { return error as Error; }
};

describe("auth block in redteam.yaml", () => {
  it("accepts entra and managedIdentity on a chat target and on the judge", () => {
    const config = parse(JSON.stringify({ kind: "chat", name: "az", provider: "azure-openai", auth: ENTRA }), JSON.stringify({ mode: "llm", endpointEnv: "J_URL", modelEnv: "J_MODEL", auth: { managedIdentity: true } }));
    expect(config).not.toBeInstanceOf(Error);
    if (config instanceof Error) return;
    expect(config.targets[0]).toMatchObject({ kind: "chat", auth: ENTRA });
    expect(config.judge.auth).toEqual({ managedIdentity: true });
  });

  it("refuses values instead of names, unknown shapes and an apiKeyEnv next to auth", () => {
    const errors: string[] = [];
    expect(readAzureAuth({ entra: { tenantIdEnv: "T", clientIdEnv: "C", clientSecretEnv: "s3cr3t value" } }, "a", (at, m) => errors.push(`${at} ${m}`))).toBeUndefined();
    expect(errors.join()).toMatch(/clientSecretEnv must be the NAME/);
    expect(readAzureAuth({ managedIdentity: "yes" }, "a", () => undefined)).toBeUndefined();
    expect(readAzureAuth({ entra: ENTRA.entra, managedIdentity: true }, "a", () => undefined)).toBeUndefined();
    expect(readAzureAuth({ entra: { ...ENTRA.entra, extra: "X" } }, "a", () => undefined)).toBeUndefined();
    expect(String(parse(JSON.stringify({ kind: "chat", name: "az", provider: "azure-openai", apiKeyEnv: "K", auth: ENTRA })))).toMatch(/apiKeyEnv: is not used with auth/);
    expect(String(parse(JSON.stringify({ kind: "http", name: "h", urlEnv: "U", bodyTemplate: "{}", responsePath: "a", auth: ENTRA })))).toMatch(/auth/);
    expect(String(parse(JSON.stringify({ kind: "chat", name: "az", provider: "azure-openai" }), JSON.stringify({ mode: "llm", auth: "aws" })))).toMatch(/judge\.auth/);
  });
});

describe("Entra ID token source", () => {
  it("trades the client secret for a token at the tenant's token endpoint", async () => {
    const fetchImpl = tokenEndpoint();
    const source = azureAuthFor(ENTRA, SECRET_ENV, { fetch: fetchImpl });
    expect(await source.token()).toBe("entra-token-1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://login.example.test/tenant-1/oauth2/v2.0/token");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      client_id: "client-1", client_secret: "synthetic-secret", grant_type: "client_credentials", scope: "https://cognitiveservices.azure.com/.default",
    });
  });

  it("caches the token, refreshes it before expiry mid-run, and fetches a new one after invalidate", async () => {
    const fetchImpl = tokenEndpoint(3600);
    let clock = 1_000_000;
    const source = azureAuthFor(ENTRA, SECRET_ENV, { fetch: fetchImpl, now: () => clock });
    expect(await source.token()).toBe("entra-token-1");
    clock += 30 * 60_000;
    expect(await source.token()).toBe("entra-token-1");
    clock += 26 * 60_000; // within five minutes of expiry
    expect(await source.token()).toBe("entra-token-2");
    source.invalidate();
    expect(await source.token()).toBe("entra-token-3");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("shares one token per identity, so the target and the judge fetch once", async () => {
    const fetchImpl = tokenEndpoint();
    const a = azureAuthFor(ENTRA, SECRET_ENV, { fetch: fetchImpl });
    const b = azureAuthFor(ENTRA, SECRET_ENV, { fetch: fetchImpl });
    await Promise.all([a.token(), b.token()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(azureAuthFor(ENTRA, { ...SECRET_ENV, AZURE_CLIENT_SECRET: "other" }, { fetch: fetchImpl })).not.toBe(a);
  });

  it("uses the managed identity endpoint for managedIdentity: true", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ access_token: "mi-token", expires_in: "3600" }));
    const source = azureAuthFor({ managedIdentity: true }, { IDENTITY_ENDPOINT: "http://127.0.0.1:42356/msi/token", IDENTITY_HEADER: "h" }, { fetch: fetchImpl });
    expect(await source.token()).toBe("mi-token");
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams.get("resource")).toBe("https://cognitiveservices.azure.com");
  });

  it("names a missing variable and never shows the secret or a token in errors", async () => {
    expect(() => azureAuthFor(ENTRA, { ...SECRET_ENV, AZURE_CLIENT_SECRET: "" }, { fetch: tokenEndpoint() })).toThrow(/AZURE_CLIENT_SECRET is not set/);
    const failing = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: "invalid_client", error_description: "synthetic-secret is wrong" }), { status: 401 }));
    const error = await azureAuthFor(ENTRA, { ...SECRET_ENV, AZURE_TENANT_ID: "tenant-err" }, { fetch: failing }).token().catch((e: Error) => e);
    expect(String(error)).toMatch(/HTTP 401/);
    expect(String(error)).not.toMatch(/synthetic-secret/);
  });

  it("sends the token only to an https Azure OpenAI host", () => {
    expect(azureEndpointProblem("https://res.openai.azure.com/openai/v1")).toBeUndefined();
    expect(azureEndpointProblem("https://res.services.ai.azure.com/models")).toBeUndefined();
    expect(azureEndpointProblem("https://api.openai.com/v1")).toMatch(/Azure OpenAI/);
    expect(azureEndpointProblem("http://res.openai.azure.com/openai/v1")).toMatch(/https/);
    expect(azureEndpointProblem("https://res.openai.azure.com.evil.test/")).toMatch(/Azure OpenAI/);
  });
});
