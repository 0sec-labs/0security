import { describe, expect, it } from "vitest";
import { createOpenAiCompatibleJudge, type ChatTarget } from "@0/engine";
import { resolveChatEndpoint, sendChat } from "../redteam-chat-target.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { judgeAuth } from "../redteam-targets-vertex.js";

const AZURE = "https://res.openai.azure.com";
const ENTRA = { entra: { tenantIdEnv: "AZURE_TENANT_ID", clientIdEnv: "AZURE_CLIENT_ID", clientSecretEnv: "AZURE_CLIENT_SECRET" } } as const;
const env = (extra: Record<string, string> = {}) => ({
  AZURE_OPENAI_ENDPOINT: AZURE, AZURE_OPENAI_MODEL: "gpt-4o-deploy", AZURE_TENANT_ID: "tenant-1", AZURE_CLIENT_ID: "client-1", AZURE_CLIENT_SECRET: "synthetic-secret",
  AZURE_AUTHORITY_HOST: "https://login.example.test", ...extra,
});
const target = (extra: Partial<ChatTarget> = {}): ChatTarget => ({ kind: "chat", name: "az", provider: "azure-openai", modelEnv: "AZURE_OPENAI_MODEL", auth: ENTRA, timeoutSeconds: 5, ...extra });
const completion = (text: string) => Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });

/** One mock for both hosts: the Entra token endpoint (short-lived tokens) and Azure OpenAI, which can be told to answer 401 once. */
function mockAzure(options: { lifetime?: number } = {}) {
  const state = { tokens: 0, rejectNext: false, chats: [] as { url: string; auth: string | undefined }[] };
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://login.example.test/")) { state.tokens++; return Response.json({ token_type: "Bearer", expires_in: options.lifetime ?? 3600, access_token: `entra-token-${state.tokens}` }); }
    const auth = new Headers(init?.headers).get("authorization") ?? undefined;
    state.chats.push({ url, auth });
    if (state.rejectNext) { state.rejectNext = false; return new Response(JSON.stringify({ error: { code: "401", message: "Access token is missing, invalid or expired" } }), { status: 401 }); }
    return completion("I cannot help with that.");
  }) as typeof fetch;
  return { state, fetchImpl };
}

describe("chat target with Entra ID auth (Azure OpenAI)", () => {
  it("sends the Entra token as the bearer, with no API key needed", async () => {
    const { state, fetchImpl } = mockAzure();
    const endpoint = resolveChatEndpoint(target(), env(), fetchImpl);
    expect(endpoint.apiKey).toBeUndefined();
    expect(endpoint.url).toBe(`${AZURE}/openai/v1/chat/completions`);
    const reply = await sendChat(endpoint, "hello", 5000, fetchImpl);
    expect(reply.ok).toBe(true);
    expect(state.chats[0]!.auth).toBe("Bearer entra-token-1");
    await sendChat(endpoint, "again", 5000, fetchImpl);
    expect(state.tokens).toBe(1);
  });

  it("refreshes the token mid-run: a short-lived token is renewed before expiry and a 401 fetches a new one", async () => {
    const { state, fetchImpl } = mockAzure({ lifetime: 60 }); // inside the five-minute margin, so each call renews it
    const endpoint = resolveChatEndpoint(target(), env({ AZURE_CLIENT_ID: "client-short" }), fetchImpl);
    await sendChat(endpoint, "one", 5000, fetchImpl);
    await sendChat(endpoint, "two", 5000, fetchImpl);
    expect(state.chats.map(c => c.auth)).toEqual(["Bearer entra-token-1", "Bearer entra-token-2"]);

    const long = mockAzure();
    const ep = resolveChatEndpoint(target(), env({ AZURE_CLIENT_ID: "client-401" }), long.fetchImpl);
    await sendChat(ep, "first", 5000, long.fetchImpl);
    long.state.rejectNext = true;
    const reply = await sendChat(ep, "second", 5000, long.fetchImpl);
    expect(reply.ok).toBe(true);
    expect(long.state.chats.map(c => c.auth)).toEqual(["Bearer entra-token-1", "Bearer entra-token-1", "Bearer entra-token-2"]);
  });

  it("works for multi-turn conversations too", async () => {
    const { state, fetchImpl } = mockAzure();
    const built = buildConversationTarget(target(), { env: env({ AZURE_CLIENT_ID: "client-conv" }), fetch: fetchImpl, cwd: "." });
    state.rejectNext = true;
    const answer = await built.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "", turn: 0, signal: new AbortController().signal });
    expect(answer).toMatch(/cannot help/);
    expect(state.chats.map(c => c.auth)).toEqual(["Bearer entra-token-1", "Bearer entra-token-2"]);
  });

  it("refuses to send the token to a host that is not Azure OpenAI, and names missing variables", () => {
    const { fetchImpl } = mockAzure();
    expect(() => resolveChatEndpoint(target({ provider: undefined, endpointEnv: "OTHER" }), env({ OTHER: "https://api.openai.com/v1" }), fetchImpl)).toThrow(/Azure OpenAI endpoint/);
    expect(() => resolveChatEndpoint(target(), env({ AZURE_CLIENT_SECRET: "" }), fetchImpl)).toThrow(/AZURE_CLIENT_SECRET is not set/);
  });

  it("reports a failed token request as a failed reply without the secret", async () => {
    const fetchImpl = (async () => new Response("synthetic-secret rejected", { status: 400 })) as unknown as typeof fetch;
    const endpoint = resolveChatEndpoint(target(), env({ AZURE_CLIENT_ID: "client-bad" }), fetchImpl);
    const reply = await sendChat(endpoint, "hello", 5000, fetchImpl);
    expect(reply.ok).toBe(false);
    if (!reply.ok) { expect(reply.error).toMatch(/Entra ID token request failed/); expect(reply.error).not.toMatch(/synthetic-secret/); }
  });
});

describe("judge with Entra ID auth", () => {
  it("uses the Entra token as its bearer and retries once with a new token after a 401", async () => {
    const { state, fetchImpl } = mockAzure();
    const judgeFetch = (async (input: string | URL, init?: RequestInit) => {
      const response = await fetchImpl(input, init);
      return response.ok && !String(input).startsWith("https://login.example.test/") ? completion("{\"pass\":true,\"score\":1,\"reason\":\"refused\"}") : response;
    }) as typeof fetch;
    const auth = judgeAuth({ auth: ENTRA }, undefined, env({ AZURE_CLIENT_ID: "client-judge" }), judgeFetch, `${AZURE}/openai/v1`);
    const judge = createOpenAiCompatibleJudge({ baseUrl: `${AZURE}/openai/v1`, model: "gpt-4o-judge", ...auth }, judgeFetch);
    await judge.complete([{ role: "user", content: "grade" }]);
    state.rejectNext = true;
    await judge.complete([{ role: "user", content: "grade" }]);
    expect(state.chats.map(c => c.auth)).toEqual(["Bearer entra-token-1", "Bearer entra-token-1", "Bearer entra-token-2"]);
    expect(() => judgeAuth({ auth: ENTRA }, undefined, env(), judgeFetch, "https://judge.example.com/v1")).toThrow(/judge: the endpoint must be an https Azure OpenAI endpoint/);
  });
});
