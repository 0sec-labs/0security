/**
 * Cyber access programs (standard / daybreak_blue / daybreak_red) on the pi-ai Responses routes: what the request
 * carries, what is confirmed, denial and cancellation receipts, forks, the idle-boundary selection and the atomic
 * reconfigure rules. Complements access-program.test.ts (route matrix, worker bindings, observation). The provider is
 * a stubbed global fetch; the values are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetFallbackChainForTests } from "../providers/fallback.js";
import { __resetChatGptCodexAuthStateForTests } from "../providers/codex-auth.js";
import { PiAiRuntime } from "./runtime.js";
import type { CyberAccessProgram, RuntimeConfig } from "../types.js";

const base: RuntimeConfig = { type: "api", timeout: 1000, provider: "openai", model: "gpt-fixture", env: { OPENAI_API_KEY: "synthetic", OPENAI_BASE_URL: "https://api.openai.com/v1", OPENAI_WIRE_API: "responses", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "" } };

const complete = (program?: unknown): Response => {
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "response-fixture", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: "Done" },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "response-fixture", status: "completed", output: [message], usage: { input_tokens: 2, output_tokens: 1 }, ...(program === undefined ? {} : { access_programs: { cyber: program } }) } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
};
const denied = (): Response => new Response('{"error":{"code":"access_program_not_enabled"}}', { status: 403, headers: { "content-type": "application/json" } });
const bodyOf = (call: number): Record<string, any> => JSON.parse(String(vi.mocked(fetch).mock.calls[call]![1]?.body));

beforeEach(() => {
  __resetFallbackChainForTests();
  __resetChatGptCodexAuthStateForTests();
  vi.stubGlobal("fetch", vi.fn(async () => complete()));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); __resetFallbackChainForTests(); __resetChatGptCodexAuthStateForTests(); });

describe("public Responses cyber access program", () => {
  it.each(["standard", "daybreak_blue", "daybreak_red"] as CyberAccessProgram[])("sends explicit %s and retains the confirmed response separately", async (program) => {
    const callback = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(complete(program));
    const runtime = new PiAiRuntime({ ...base, cyberAccessProgram: program, onAccessProgram: callback });
    const result = await runtime.executeNative("Synthetic", [], []);
    expect(bodyOf(0).access_programs).toEqual({ cyber: program });
    expect(result.accessProgram).toEqual({ requested: program, confirmed: program });
    expect(callback).toHaveBeenCalledWith(result.accessProgram);
  });

  it.each([undefined, null, "invalid"])("does not infer confirmation from success or invalid metadata %s", async (program) => {
    vi.mocked(fetch).mockResolvedValueOnce(complete(program));
    const result = await new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_blue" }).executeNative("Synthetic", [], []);
    expect(result.accessProgram).toEqual({ requested: "daybreak_blue" });
  });

  it("retains the requested program on a provider access denial without fallback", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(denied());
    const result = await new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_red" }).executeNative("Synthetic", [], []);
    expect(result.stopReason).toBe("error");
    expect(result.accessProgram).toEqual({ requested: "daybreak_red" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retains the requested program on pre-dispatch cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await new PiAiRuntime({ ...base, cyberAccessProgram: "standard" }).executeNative("Synthetic", [], [], undefined, controller.signal);
    expect(result.cancelled).toBe(true);
    expect(result.accessProgram).toEqual({ requested: "standard" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves selection and callback through a same-provider fork", async () => {
    const callback = vi.fn();
    const runtime = new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_blue", onAccessProgram: callback });
    const child = await runtime.forkForSubagent(1000);
    await child.executeNative("Synthetic", [], []);
    expect(bodyOf(0).access_programs).toEqual({ cyber: "daybreak_blue" });
    expect(callback).toHaveBeenCalledWith({ requested: "daybreak_blue" });
  });

  it("sends the program and observes provider metadata through the text-only execute() interface", async () => {
    const callback = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(complete("standard"));
    await new PiAiRuntime({ ...base, cyberAccessProgram: "standard", onAccessProgram: callback }).execute("Synthetic");
    expect(callback).toHaveBeenCalledWith({ requested: "standard", confirmed: "standard" });
    expect(bodyOf(0).access_programs).toEqual({ cyber: "standard" });
  });

  it("does not leak a simultaneous request's confirmation into an absent receipt", async () => {
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(complete("daybreak_red"));
    const runtime = new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_blue" });
    const pending = runtime.executeNative("first", [], []);
    const other = await runtime.executeNative("second", [], []);
    finish(complete());
    expect(other.accessProgram).toEqual({ requested: "daybreak_blue", confirmed: "daybreak_red" });
    expect((await pending).accessProgram).toEqual({ requested: "daybreak_blue" });
  });
});

// Codex rust-v0.167.0 core/cyber_access_program.rs::for_auth explicitly forwards access_programs for ChatGPT auth;
// the canonical backend is model-provider-info's CHATGPT_CODEX_BASE_URL. Only synthetic token/account strings here.
describe("canonical ChatGPT Codex subscription cyber selection", () => {
  const subscription: RuntimeConfig = { ...base, provider: "chatgpt-codex", env: {
    ZERO_CHATGPT_ACCESS_TOKEN: "synthetic-access-token", ZERO_CHATGPT_ACCOUNT_ID: "synthetic-account",
    ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "",
  } };

  it.each(["standard", "daybreak_blue", "daybreak_red"] as CyberAccessProgram[])("sends %s with the captured OAuth account and the exact endpoint", async (program) => {
    vi.mocked(fetch).mockResolvedValueOnce(complete(program));
    const callback = vi.fn();
    const runtime = new PiAiRuntime({ ...subscription, cyberAccessProgram: program, onAccessProgram: callback });
    const child = await runtime.forkForSubagent(1000);
    const result = await child.executeNative("Synthetic authorized source", [], []);
    const [url, options] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(JSON.parse(String(options?.body)).access_programs).toEqual({ cyber: program });
    const headers = new Headers(options?.headers);
    expect(headers.get("Authorization")).toBe("Bearer synthetic-access-token");
    expect(headers.get("ChatGPT-Account-Id")).toBe("synthetic-account");
    expect(result.accessProgram).toEqual({ requested: program, confirmed: program });
    expect(callback).toHaveBeenCalledWith(result.accessProgram);
  });

  it("retains the request without claiming account entitlement when the backend denies", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(denied());
    const result = await new PiAiRuntime({ ...subscription, cyberAccessProgram: "daybreak_blue" }).executeNative("Synthetic", [], []);
    expect(result.stopReason).toBe("error");
    expect(result.accessProgram).toEqual({ requested: "daybreak_blue" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an API-key credential on the explicit subscription route", () => {
    expect(() => new PiAiRuntime({ ...subscription, apiKey: "synthetic-api-key", cyberAccessProgram: "daybreak_blue" })).toThrow(/explicit OpenAI/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("changes selection at an idle boundary without changing the captured account", async () => {
    const runtime = new PiAiRuntime(subscription);
    expect(runtime.cyberAccessProgramConfiguration()).toEqual({ options: ["standard", "daybreak_blue", "daybreak_red"] });
    expect(fetch).not.toHaveBeenCalled();
    runtime.setCyberAccessProgram("daybreak_blue");
    expect(runtime.getCyberAccessProgram()).toBe("daybreak_blue");
    await runtime.executeNative("Synthetic", [], []);
    expect(new Headers(vi.mocked(fetch).mock.calls[0]![1]?.headers).get("ChatGPT-Account-Id")).toBe("synthetic-account");
    runtime.setCyberAccessProgram(null);
    expect(runtime.getCyberAccessProgram()).toBeUndefined();
  });

  it("reports an unsupported route without mutating a noncanonical connection", () => {
    const runtime = new PiAiRuntime({ ...base, env: { ...base.env, OPENAI_BASE_URL: "https://proxy.example/v1" } });
    expect(runtime.cyberAccessProgramConfiguration()).toMatchObject({ options: [], unavailableReason: expect.any(String) });
    expect(() => runtime.setCyberAccessProgram("daybreak_blue")).toThrow(/canonical endpoint/);
    expect(runtime.getCyberAccessProgram()).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains only the owning runtime receipt and clears it on selection changes", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(complete("daybreak_blue"));
    const runtime = new PiAiRuntime({ ...subscription, cyberAccessProgram: "daybreak_blue" });
    await runtime.executeNative("Synthetic", [], []);
    expect(runtime.cyberAccessProgramConfiguration().confirmed).toBe("daybreak_blue");
    runtime.setCyberAccessProgram("standard");
    expect(runtime.cyberAccessProgramConfiguration().confirmed).toBeUndefined();
    const child = await runtime.forkForSubagent(1000);
    vi.mocked(fetch).mockResolvedValueOnce(complete("standard"));
    await child.executeNative("Synthetic child", [], []);
    expect(runtime.cyberAccessProgramConfiguration().confirmed).toBeUndefined();
  });

  it("requires a captured account identity rather than selecting another account", () => {
    expect(() => new PiAiRuntime({ ...subscription, env: { ...subscription.env, ZERO_CHATGPT_ACCOUNT_ID: "" }, cyberAccessProgram: "daybreak_blue" })).toThrow(/captured ChatGPT Codex OAuth account/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("atomic cyber selection changes", () => {
  it("explicit UI selection binds an already captured implicitly detected connection", () => {
    const runtime = new PiAiRuntime({ ...base, provider: undefined });
    expect(runtime.cyberAccessProgramConfiguration().options).toContain("daybreak_blue");
    runtime.setCyberAccessProgram("daybreak_blue");
    expect(runtime.getCyberAccessProgram()).toBe("daybreak_blue");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rolls back both a clear and connection changes when the replacement configuration fails", () => {
    const runtime = new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_blue" });
    const identity = runtime.connectionIdentity();
    expect(() => runtime.reconfigure({ provider: "chatgpt-plan", cyberAccessProgram: null, env: {} })).toThrow();
    expect(runtime.connectionIdentity()).toBe(identity);
    expect(runtime.getCyberAccessProgram()).toBe("daybreak_blue");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("supports an atomic provider replacement and explicit program clear", () => {
    const runtime = new PiAiRuntime({ ...base, cyberAccessProgram: "daybreak_blue" });
    runtime.reconfigure({ provider: "deepseek", model: "deepseek-chat", cyberAccessProgram: null, env: { DEEPSEEK_API_KEY: "synthetic", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" } });
    expect(runtime.resolvedProvider()).toBe("deepseek");
    expect(runtime.getCyberAccessProgram()).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
