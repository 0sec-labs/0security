import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "../pi/runtime.js";
import { assertAzureEntraEndpoint, azureEntraEnabled, azureEntraSource, createAzureEntraTokenProvider } from "./azure-entra.js";
import { detectProvider } from "./provider-detect.js";

// Response bodies follow the documented shapes:
//  - Entra client-credentials v2 token response:
//    https://learn.microsoft.com/entra/identity-platform/v2-oauth2-client-creds-grant-flow#successful-response
//  - Azure VM instance metadata token response (expires_in and expires_on are strings):
//    https://learn.microsoft.com/entra/identity/managed-identities-azure-resources/how-to-use-vm-token
const ENTRA_BODY = { token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: "synthetic-entra-token" };
const IMDS_BODY = { access_token: "synthetic-imds-token", client_id: "00000000-0000-0000-0000-000000000000", expires_in: "86400", expires_on: String(Math.floor(Date.now() / 1000) + 86_400), ext_expires_in: "86400", not_before: "1506397473", resource: "https://cognitiveservices.azure.com", token_type: "Bearer" };

const fixtures = mkdtempSync(join(tmpdir(), "azure-entra-test-"));
const assertionFile = join(fixtures, "federated-token");
writeFileSync(assertionFile, "synthetic-assertion\n");

const wiEnv = { AZURE_OPENAI_AUTH: "entra", AZURE_FEDERATED_TOKEN_FILE: assertionFile, AZURE_CLIENT_ID: "client-1", AZURE_TENANT_ID: "tenant-1", AZURE_AUTHORITY_HOST: "https://login.example.test/" };

describe("azure entra token provider", () => {
  it("selects the identity source from the environment", () => {
    expect(azureEntraEnabled({ AZURE_OPENAI_AUTH: " Entra " })).toBe(true);
    expect(azureEntraEnabled({ AZURE_OPENAI_AUTH: "key" })).toBe(false);
    expect(azureEntraSource(wiEnv)).toBe("workload-identity");
    expect(azureEntraSource({ IDENTITY_ENDPOINT: "http://127.0.0.1:42356/msi/token", IDENTITY_HEADER: "h" })).toBe("managed-identity-endpoint");
    expect(azureEntraSource({})).toBe("instance-metadata");
  });

  it.each([
    [{ AZURE_FEDERATED_TOKEN_FILE: assertionFile, AZURE_CLIENT_ID: "client-1" }, /workload identity/],
    [{ AZURE_FEDERATED_TOKEN_FILE: assertionFile, AZURE_TENANT_ID: "tenant-1",
      IDENTITY_ENDPOINT: "http://127.0.0.1:42356/token", IDENTITY_HEADER: "fixture" }, /workload identity/],
    [{ IDENTITY_ENDPOINT: "http://127.0.0.1:42356/token" }, /managed identity/],
    [{ IDENTITY_HEADER: "fixture" }, /managed identity/],
  ] as const)("rejects partial explicit identity settings without contacting another identity source", async (env, error) => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(createAzureEntraTokenProvider({ env, fetchImpl }).getToken()).rejects.toThrow(error);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("exchanges the federated assertion for a token (workload identity)", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ENTRA_BODY));
    const token = await createAzureEntraTokenProvider({ env: wiEnv, fetchImpl }).getToken();
    expect(token).toBe("synthetic-entra-token");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://login.example.test/tenant-1/oauth2/v2.0/token");
    expect(init?.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      client_id: "client-1",
      scope: "https://cognitiveservices.azure.com/.default",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "synthetic-assertion",
      grant_type: "client_credentials",
    });
  });

  it("reads the instance metadata service with the Metadata header", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(IMDS_BODY));
    const token = await createAzureEntraTokenProvider({ env: { AZURE_OPENAI_AUTH: "entra", AZURE_CLIENT_ID: "uami-1" }, fetchImpl }).getToken();
    expect(token).toBe("synthetic-imds-token");
    const [url, init] = fetchImpl.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe("http://169.254.169.254/metadata/identity/oauth2/token");
    expect(parsed.searchParams.get("resource")).toBe("https://cognitiveservices.azure.com");
    expect(parsed.searchParams.get("client_id")).toBe("uami-1");
    expect(new Headers(init?.headers).get("Metadata")).toBe("true");
  });

  it("uses the host-injected managed identity endpoint", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(IMDS_BODY));
    await createAzureEntraTokenProvider({ env: { AZURE_OPENAI_AUTH: "entra", IDENTITY_ENDPOINT: "http://127.0.0.1:42356/msi/token", IDENTITY_HEADER: "synthetic-header" }, fetchImpl }).getToken();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toContain("http://127.0.0.1:42356/msi/token?api-version=2019-08-01");
    expect(new Headers(init?.headers).get("X-IDENTITY-HEADER")).toBe("synthetic-header");
  });

  it.each([
    ["null body", null, "was not a JSON object"],
    ["array body", [], "was not a JSON object"],
    ["malformed token", { access_token: "credential-fixture\n invalid" }, "contained an invalid access token"],
  ] as const)("rejects a %s without caching the response", async (_name, body, message) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(Response.json(ENTRA_BODY));
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl });
    await expect(provider.getToken()).rejects.toThrow(new Error(`Entra ID token response ${message}.`));
    await expect(provider.getToken()).resolves.toBe(ENTRA_BODY.access_token);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // `az account get-access-token --output json` (Azure CLI 2.54 and later also prints expires_on):
  // https://learn.microsoft.com/cli/azure/account#az-account-get-access-token
  describe("azure cli source", () => {
    const cliEnv = { AZURE_OPENAI_AUTH: "entra", AZURE_OPENAI_ENTRA_SOURCE: " Azure-CLI " };
    const cliBody = (extra: Record<string, unknown> = {}) => JSON.stringify({ accessToken: "synthetic-cli-token", expiresOn: "2099-01-01 10:00:00.000000", subscription: "fixture-sub", tenant: "fixture-tenant", tokenType: "Bearer", ...extra });

    it("is chosen only by name, before the machine identity variables", () => {
      expect(azureEntraSource({ ...wiEnv, AZURE_OPENAI_ENTRA_SOURCE: "azure-cli" })).toBe("azure-cli");
      expect(() => azureEntraSource({ AZURE_OPENAI_ENTRA_SOURCE: "powershell" })).toThrow(/accepts only azure-cli/);
    });

    it("runs az with fixed arguments, sends no HTTP request of its own and caches the token", async () => {
      const azureCli = vi.fn<(args: readonly string[], signal: AbortSignal) => Promise<string>>().mockResolvedValue(cliBody({ expires_on: Math.floor(Date.now() / 1000) + 3600 }));
      const fetchImpl = vi.fn<typeof fetch>();
      const tokens = createAzureEntraTokenProvider({ env: { ...cliEnv, AZURE_TENANT_ID: "contoso.onmicrosoft.com" }, azureCli, fetchImpl });
      expect(await tokens.getToken()).toBe("synthetic-cli-token");
      expect(await tokens.getToken()).toBe("synthetic-cli-token");
      expect(azureCli).toHaveBeenCalledTimes(1);
      expect(azureCli.mock.calls[0]![0]).toEqual(["account", "get-access-token", "--resource", "https://cognitiveservices.azure.com", "--output", "json", "--tenant", "contoso.onmicrosoft.com"]);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("reads the local expiresOn of older CLIs and refreshes after it", async () => {
      let now = Date.parse("2099-01-01T09:00:00");
      const azureCli = vi.fn<(args: readonly string[], signal: AbortSignal) => Promise<string>>().mockResolvedValue(cliBody());
      const tokens = createAzureEntraTokenProvider({ env: cliEnv, azureCli, now: () => now });
      await tokens.getToken();
      now = Date.parse("2099-01-01T09:50:00");
      await tokens.getToken();
      expect(azureCli).toHaveBeenCalledTimes(1);
      now = Date.parse("2099-01-01T09:56:00");
      await tokens.getToken();
      expect(azureCli).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["the CLI fails", () => Promise.reject(new Error("ERROR: Please run 'az login' secret-detail")), /run az login/],
      ["the output is not JSON", () => Promise.resolve("not json secret-detail"), /was not JSON/],
      ["there is no token", () => Promise.resolve(JSON.stringify({ expiresOn: "2099-01-01 10:00:00" })), /no access token/],
      ["the token expired", () => Promise.resolve(JSON.stringify({ accessToken: "t", expires_on: 1_600_000_000 })), /expired/],
    ] as const)("fails with a fixed message when %s", async (_name, azureCli, error) => {
      const failure = createAzureEntraTokenProvider({ env: cliEnv, azureCli }).getToken();
      await expect(failure).rejects.toThrow(error);
      await expect(failure).rejects.not.toThrow(/secret-detail/);
    });

    it("refuses a tenant that could be read as another argument", async () => {
      const azureCli = vi.fn<(args: readonly string[], signal: AbortSignal) => Promise<string>>();
      await expect(createAzureEntraTokenProvider({ env: { ...cliEnv, AZURE_TENANT_ID: "--debug" }, azureCli }).getToken()).rejects.toThrow(/AZURE_TENANT_ID/);
      expect(azureCli).not.toHaveBeenCalled();
    });
  });

  it("caches until shortly before expiry, then refreshes", async () => {
    let clock = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ access_token: `t${fetchImpl.mock.calls.length}`, expires_in: 3600 }));
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl, now: () => clock });
    expect(await provider.getToken()).toBe("t1");
    clock = 3000 * 1000;
    expect(await provider.getToken()).toBe("t1");
    clock = 3400 * 1000;
    expect(await provider.getToken()).toBe("t2");
  });

  it("refreshes using the earlier of the absolute and relative expiration times", async () => {
    let clock = 1_800_000_000_000;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "first", expires_in: 3600, expires_on: String(clock / 1000 + 600) }))
      .mockResolvedValueOnce(Response.json({ access_token: "refreshed", expires_in: 3600 }));
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl, now: () => clock });
    expect(await provider.getToken()).toBe("first");
    clock += 301_000;
    expect(await provider.getToken()).toBe("refreshed");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("shares one request between concurrent callers", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(ENTRA_BODY));
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl });
    await Promise.all([provider.getToken(), provider.getToken(), provider.getToken()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("cancels only the departing token waiter (first caller=%s)", async firstCaller => {
    const caller = new AbortController();
    const response = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl });
    const first = provider.getToken(firstCaller ? caller.signal : undefined);
    const second = provider.getToken(firstCaller ? undefined : caller.signal);
    caller.abort();
    await expect(firstCaller ? first : second).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    response.resolve(Response.json(ENTRA_BODY));
    await expect(firstCaller ? second : first).resolves.toBe(ENTRA_BODY.access_token);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not start a token request for an already cancelled caller", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createAzureEntraTokenProvider({ env: wiEnv, fetchImpl });
    await expect(provider.getToken(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails with a message that holds no response body or secret", async () => {
    const body = JSON.stringify({ error: "invalid_client", error_description: "AADSTS700024: leaked-detail" });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 401 }));
    const error = await createAzureEntraTokenProvider({ env: wiEnv, fetchImpl }).getToken().catch((e: Error) => e);
    expect((error as Error).message).toContain("HTTP 401");
    expect((error as Error).message).not.toContain("leaked-detail");
  });

  it("rejects a response without an access token", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ token_type: "Bearer" }));
    await expect(createAzureEntraTokenProvider({ env: wiEnv, fetchImpl }).getToken()).rejects.toThrow(/no access token/);
  });

  it("hides transport errors behind a fixed message", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.1 with synthetic-assertion"));
    const error = await createAzureEntraTokenProvider({ env: wiEnv, fetchImpl }).getToken().catch((e: Error) => e);
    expect((error as Error).message).toContain("workload-identity");
    expect((error as Error).message).not.toContain("synthetic-assertion");
  });

  it("uses the authority the operator named", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ENTRA_BODY));
    const named = { ...wiEnv, AZURE_AUTHORITY_HOST: "https://login.example.test" };
    await expect(createAzureEntraTokenProvider({ env: named, fetchImpl }).getToken()).resolves.toBe("synthetic-entra-token");
  });

  it("requires an https authority", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const env = { ...wiEnv, AZURE_AUTHORITY_HOST: "http://login.example.test" };
    await expect(createAzureEntraTokenProvider({ env, fetchImpl }).getToken()).rejects.toThrow(/https/);
  });
});

describe("azure openai with entra id through the runtime", () => {
  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (/^(?:ZERO_|OPENAI_|OPENROUTER_|ANTHROPIC_|AZURE_|DEEPSEEK_|Z_AI_|KIMI_|QWEN_|XAI_|OPENCODE_|TOGETHER_|GMI_|IDENTITY_)/.test(key)) vi.stubEnv(key, undefined);
    }
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const env = { ...wiEnv, AZURE_OPENAI_BASE_URL: "https://tenant-resource.openai.azure.com/openai/v1", AZURE_OPENAI_MODEL: "gpt-deploy", AZURE_OPENAI_WIRE_API: "chat_completions", ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_CODEX_AUTH_JSON_PATH: "/nonexistent/0-test/auth.json" };

  it("detects azure with no key when entra is on", () => {
    const detected = detectProvider(undefined, "gpt-deploy", env, "azure");
    expect(detected.provider).toBe("azure");
  });

  it("never falls back to OPENAI_BASE_URL or the public OpenAI endpoint", () => {
    const { AZURE_OPENAI_BASE_URL: _drop, ...rest } = env;
    expect(() => detectProvider(undefined, "gpt-deploy", { ...rest, OPENAI_BASE_URL: "https://gateway.example.test/v1" }, "azure")).toThrow(/no configured credentials/);
    expect(() => detectProvider(undefined, "gpt-deploy", rest, "azure")).toThrow(/no configured credentials/);
    expect(detectProvider(undefined, "gpt-deploy", { ...rest, ZERO_SELECTED_PROVIDER: undefined, OPENAI_BASE_URL: "https://gateway.example.test/v1" }).baseUrl).not.toContain("gateway.example.test");
  });

  it("ignores the generic OpenAI endpoint in Entra mode even with a stale Azure API key", () => {
    const { AZURE_OPENAI_BASE_URL: _drop, ...rest } = env;
    const configured = { ...rest, HOME: fixtures, AZURE_OPENAI_API_KEY: "fixture-stale-key", OPENAI_BASE_URL: "https://gateway.example.test/v1" };
    expect(() => detectProvider(undefined, "gpt-deploy", configured, "azure")).toThrow(/no configured credentials/);
    expect(detectProvider(undefined, "gpt-deploy", configured).baseUrl).toBe("");
  });

  it("does not capture inactive API keys when explicit Entra mode is selected", () => {
    const configured = { ...env, AZURE_OPENAI_API_KEY: "fixture-stale-key" };
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, provider: "azure",
      apiKey: "fixture-explicit-key", model: "gpt-deploy", env: configured }, { sealedEnv: true });
    const binding = runtime.exportPrivateWorkerBinding();
    expect(binding.apiKey).toBe("entra-id");
    expect(binding.env.AZURE_OPENAI_API_KEY).toBeUndefined();
    expect(PiAiRuntime.fromPrivateWorkerBinding(binding).connectionIdentity()).toBe(runtime.connectionIdentity());
  });

  it("does not start an automatically selected Azure key route without an endpoint", async () => {
    const configured = { HOME: fixtures, ZERO_SELECTED_PROVIDER: "", ZERO_FORCE_PROVIDER: "",
      AZURE_OPENAI_API_KEY: "fixture-azure-key", AZURE_OPENAI_AUTH: "key", AZURE_OPENAI_BASE_URL: "",
      OPENAI_BASE_URL: "", OPENAI_API_KEY: "", ZERO_LLM_FALLBACK: "" };
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const runtime = new PiAiRuntime({ type: "api", timeout: 1000, model: "DeepSeek-V4-Pro", env: configured });
    expect(runtime.getConfigurationDiagnostics()).toMatchObject({ valid: false, fatalError: expect.stringContaining("AZURE_OPENAI_BASE_URL") });
    await expect(runtime.isAvailable()).resolves.toBe(false);
    expect(detectProvider(undefined, "DeepSeek-V4-Pro", { ...configured, AZURE_OPENAI_BASE_URL: undefined, OPENAI_BASE_URL: undefined }).baseUrl).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the token only to an Azure endpoint over https", async () => {
    expect(() => assertAzureEntraEndpoint("https://tenant-resource.openai.azure.com/openai/v1")).not.toThrow();
    expect(() => assertAzureEntraEndpoint("https://eu.cognitiveservices.azure.com/openai/v1")).not.toThrow();
    for (const bad of ["https://api.openai.com/v1", "http://tenant-resource.openai.azure.com/openai/v1", "https://openai.azure.com.evil.test/v1", "", "not a url"]) {
      expect(() => assertAzureEntraEndpoint(bad)).toThrow(/Entra ID sign-in/);
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ENTRA_BODY));
    vi.stubGlobal("fetch", fetchMock);
    const rt = new PiAiRuntime({ type: "api", timeout: 1000, provider: "azure", model: "gpt-deploy", env: { ...env, AZURE_OPENAI_BASE_URL: "https://api.openai.com/v1" } });
    const result = await rt.executeNative("sys", [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }], []);
    expect(result.error).toMatch(/only to an Azure OpenAI endpoint/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports incomplete workload identity before requesting credentials or inference", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const rt = new PiAiRuntime({ type: "api", timeout: 1000, provider: "azure", model: "gpt-deploy",
      env: { ...env, AZURE_TENANT_ID: "" } });
    const result = await rt.executeNative("sys", [{ role: "user", content: [{ type: "text", text: "hi" }] }], []);
    expect(result.error).toMatch(/workload identity needs/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an expired token before sending an inference request", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      access_token: "expired-fixture", expires_in: 3600, expires_on: String(Math.floor(Date.now() / 1000) - 60),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const rt = new PiAiRuntime({ type: "api", timeout: 1000, provider: "azure", model: "gpt-deploy", env });
    const result = await rt.executeNative("sys", [{ role: "user", content: [{ type: "text", text: "hi" }] }], []);
    expect(result.error).toMatch(/expired access token/);
    expect(result.error).not.toContain("expired-fixture");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/^https:\/\/login\.example\.test\//);
  });

  it("sends the bearer token and no api-key header, and reuses the token", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).startsWith("https://login.example.test/")) return Response.json(ENTRA_BODY);
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const rt = new PiAiRuntime({ type: "api", timeout: 1000, provider: "azure", model: "gpt-deploy", env });
    const msgs = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
    await rt.executeNative("sys", msgs, []);
    await rt.executeNative("sys", msgs, []);
    const model = fetchMock.mock.calls.filter(([u]) => String(u).startsWith("https://tenant-resource.openai.azure.com/"));
    const tokenCalls = fetchMock.mock.calls.filter(([u]) => String(u).startsWith("https://login.example.test/"));
    expect(model).toHaveLength(2);
    expect(tokenCalls).toHaveLength(1);
    const headers = new Headers(model[0]![1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer synthetic-entra-token");
    expect(headers.has("api-key")).toBe(false);
  });
});
