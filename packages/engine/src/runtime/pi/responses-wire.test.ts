/**
 * The OpenAI Responses wire through PiAiRuntime, against a stubbed fetch: retained reasoning echo-back, token deltas,
 * usage receipts, images and opt-in server-side compaction. Ported from the legacy llm-api reasoning-echo, delta,
 * usage-receipts and images suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateCost } from "../../shared/index.js";
import { PiAiRuntime } from "./runtime.js";
import { runtimeFromPrivateWorkerBinding } from "../native-api.js";
import { installStreamFetch, responsesSse, responsesText, chatSse, type ResponsesItem } from "./stream-fixtures.js";
import type { NativeMessage, NativeRuntimeResult, RuntimeConfig } from "../types.js";

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const go = [user("go")];

function runtime(extra: Partial<RuntimeConfig> = {}, env: Record<string, string> = {}): PiAiRuntime {
  return new PiAiRuntime({
    type: "api", timeout: 5_000, provider: "openai", model: "gpt-5.5",
    env: { OPENAI_API_KEY: "synthetic-only", OPENAI_BASE_URL: "https://receipt.fixture/v1", OPENAI_WIRE_API: "responses", ZERO_FORCE_PROVIDER: "", ZERO_SELECTED_PROVIDER: "", ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_MAX_RETRIES: "1", ...env },
    ...extra,
  });
}

const saved = { ...process.env };
beforeEach(() => {
  for (const k of ["ZERO_FORCE_PROVIDER", "ZERO_SELECTED_PROVIDER", "ZERO_PROVIDER", "ZERO_MODEL", "ZERO_WORKBENCH_PROVIDER_PROXY", "ZERO_WORKBENCH_PROVIDER_PROXY_TOKEN", "ZERO_FEATURE_RETAINED_REASONING"]) delete process.env[k];
  process.env["ZERO_LLM_SHARED_DISPATCHER"] = "1";
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

const REASONING: ResponsesItem = {
  type: "reasoning", id: "rs_abc123", encrypted_content: "gAAAAAB-opaque-blob",
  summary: [{ type: "summary_text", text: "I should list the directory." }],
};
const CALL: ResponsesItem = { type: "function_call", call_id: "call_1", name: "list_dir", arguments: JSON.stringify({ path: "." }) };
const reply = (...items: ResponsesItem[]) => () => responsesSse({ items });

describe("Responses reasoning echo-back", () => {
  it("returns the turn's reasoning as providerRaw and keeps the summary out of content", async () => {
    installStreamFetch([reply(REASONING, CALL)]);
    const result = await runtime().executeNative("sys", go, []);
    expect(result.providerRaw).toBeDefined();
    expect(result.providerRaw!.model).toBe("gpt-5.5");
    expect(JSON.stringify(result.providerRaw!.output)).toContain("gAAAAAB-opaque-blob");
    // The summary is a paraphrase: it must not become a text block replayed as output_text every later turn.
    // pi carries the item id with the call id (`call|item`) so the reasoning item can be re-paired on replay.
    expect(result.content).toEqual([{ type: "tool_use", id: "call_1|fc_1", name: "list_dir", input: { path: "." } }]);
  });

  it("survives the session persist/resume JSON round-trip", async () => {
    installStreamFetch([reply(REASONING, CALL)]);
    const result = await runtime().executeNative("sys", go, []);
    const message: NativeMessage = { role: "assistant", content: result.content, providerRaw: result.providerRaw };
    expect((JSON.parse(JSON.stringify(message)) as NativeMessage).providerRaw).toEqual(result.providerRaw);
  });

  async function twoTurns(second: { model?: string; mutate?: (raw: NativeMessage) => void; env?: Record<string, string> } = {}): Promise<Array<Record<string, any>>> {
    const { calls } = installStreamFetch([reply(REASONING, CALL), responsesText("done")]);
    const first = await runtime().executeNative("sys", go, []);
    const assistant: NativeMessage = { role: "assistant", content: first.content, providerRaw: first.providerRaw };
    const callId = (first.content.find((b) => b.type === "tool_use") as { id: string }).id;
    second.mutate?.(assistant);
    const rt = runtime(second.model ? { model: second.model } : {}, second.env);
    await rt.executeNative("sys", [...go, assistant, { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "." }] }], []);
    return calls.filter((c) => c.method === "POST").map((c) => c.body!);
  }

  it("splices the reasoning item with its blob, immediately before the call it produced", async () => {
    const input = (await twoTurns())[1]!.input as Array<Record<string, any>>;
    const reasoningIdx = input.findIndex((item) => item.type === "reasoning");
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(input[reasoningIdx]).toMatchObject({ type: "reasoning", id: "rs_abc123", encrypted_content: "gAAAAAB-opaque-blob" });
    expect(input[reasoningIdx + 1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "list_dir" });
    expect(input.filter((item) => item.type === "function_call")).toHaveLength(1);
    expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "." });
  });

  it("falls back to the visible turn when the model differs (ensemble / model switch)", async () => {
    const input = (await twoTurns({ model: "some-other-model" }))[1]!.input as Array<Record<string, any>>;
    expect(input.some((item) => item.type === "reasoning")).toBe(false);
    expect(JSON.stringify(input)).not.toContain("gAAAAAB-opaque-blob");
    expect(input.filter((item) => item.type === "function_call")).toHaveLength(1);
  });

  it("reconstructs from visible blocks when retained reasoning is disabled for an A/B run", async () => {
    process.env["ZERO_FEATURE_RETAINED_REASONING"] = "0";
    const input = (await twoTurns())[1]!.input as Array<Record<string, any>>;
    expect(input.some((item) => item.type === "reasoning")).toBe(false);
    expect(JSON.stringify(input)).not.toContain("gAAAAAB-opaque-blob");
    expect(input.find((item) => item.type === "function_call")).toMatchObject({ call_id: "call_1", name: "list_dir" });
  });

  it("falls back when the sidecar names another provider or wire", async () => {
    for (const mutate of [
      (m: NativeMessage) => { m.providerRaw = { ...m.providerRaw!, provider: "azure" }; },
      (m: NativeMessage) => { m.providerRaw = { ...m.providerRaw!, wireApi: "chat_completions" }; },
    ]) {
      const input = (await twoTurns({ mutate }))[1]!.input as Array<Record<string, any>>;
      expect(input.some((item) => item.type === "reasoning")).toBe(false);
    }
  });

  it("a foreign Responses-style sidecar (raw output items) is never spliced", async () => {
    const input = (await twoTurns({
      mutate: (m) => { m.providerRaw = { provider: "openai", model: "gpt-5.5", wireApi: "responses", output: [REASONING, CALL] }; },
    }))[1]!.input as Array<Record<string, any>>;
    expect(input.some((item) => item.type === "reasoning")).toBe(false);
  });

  it("keeps the summary out of content when the turn ends with a message", async () => {
    installStreamFetch([reply(REASONING, { type: "message", text: "the directory is empty" })]);
    const result = await runtime().executeNative("sys", go, []);
    expect(result.content).toEqual([{ type: "text", text: "the directory is empty" }]);
    expect(JSON.stringify(result.content)).not.toContain("I should list the directory.");
  });

  it("routes the summary to onThinking once, never twice", async () => {
    installStreamFetch([reply({ ...REASONING, summary: [{ type: "summary_text", text: "First I check the listing." }, { type: "summary_text", text: "Then I read the files." }] } as ResponsesItem, CALL)]);
    const thinking: string[] = [];
    const result = await runtime().executeNative("sys", go, [], { onThinking: (t) => thinking.push(t) });
    const all = thinking.join(" ");
    expect(all.match(/First I check the listing\./g)).toHaveLength(1);
    expect(all.match(/Then I read the files\./g)).toHaveLength(1);
    expect(result.content.some((b) => b.type === "text")).toBe(false);
  });

  it("reports cached_tokens from the Responses usage payload without re-adding them", async () => {
    installStreamFetch([responsesText("ok", { input_tokens: 1000, output_tokens: 20, input_tokens_details: { cached_tokens: 768 } })]);
    expect((await runtime().executeNative("sys", go, [])).usage).toEqual({ inputTokens: 1000, outputTokens: 20, cachedInputTokens: 768 });
  });

  it("omits cachedInputTokens when the provider does not report it", async () => {
    installStreamFetch([responsesText("ok")]);
    expect((await runtime().executeNative("sys", go, [])).usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });
});

it.each(["legacy", undefined] as const)("streams through a restored worker binding with runtime kind %s", async runtimeKind => {
  const { inference } = installStreamFetch([responsesText("restored review")]);
  const binding = runtime().exportPrivateWorkerBinding();
  if (runtimeKind === undefined) delete binding.runtimeKind;
  else binding.runtimeKind = runtimeKind;
  const retiredEnv = {
    ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1",
    CLINE_API_KEY: "fixture-cline-key",
    COPILOT_API_KEY: "fixture-copilot-key",
    ZERO_COPILOT_ACCESS_TOKEN: "fixture-copilot-token",
    ZERO_GEMINI_ACCESS_TOKEN: "fixture-gemini-oauth-token",
  };
  Object.assign(binding.env, retiredEnv);
  const worker = runtimeFromPrivateWorkerBinding(JSON.parse(JSON.stringify(binding)));
  const result = await worker.executeNative("Review the supplied source.", go, []);
  expect(result).toMatchObject({
    stopReason: "end_turn", content: [{ type: "text", text: "restored review" }],
    usage: { inputTokens: 10, outputTokens: 5 },
  });
  expect(inference()).toHaveLength(1);
  expect(inference()[0]).toMatchObject({ url: "https://receipt.fixture/v1/responses", body: { model: "gpt-5.5" } });
  expect(inference()[0]?.headers.get("authorization")).toBe("Bearer synthetic-only");
  const reexported = worker.exportPrivateWorkerBinding();
  expect(reexported.runtimeKind).toBe("pi-ai");
  for (const name of Object.keys(retiredEnv)) expect(reexported.env).not.toHaveProperty(name);
});

describe("server-side compaction (opt-in)", () => {
  async function bodyFor(serverCompactionTokens?: number): Promise<Record<string, any>> {
    const { calls } = installStreamFetch([responsesText("ok")]);
    await runtime(serverCompactionTokens !== undefined ? { serverCompactionTokens } : {}).executeNative("sys", go, []);
    return calls.find((c) => c.method === "POST")!.body!;
  }
  // Absent when off: `context_management: []` is a hard 400 on this backend.
  it("is off unless asked for", async () => { expect(await bodyFor()).not.toHaveProperty("context_management"); });
  it("sends the array form with an explicit type and the requested threshold", async () => {
    expect((await bodyFor(150_000)).context_management).toEqual([{ type: "compaction", compact_threshold: 150_000 }]);
  });
  it("clamps up to the API minimum of 1000", async () => {
    expect((await bodyFor(10)).context_management).toEqual([{ type: "compaction", compact_threshold: 1000 }]);
  });

  it("replays completed Codex compaction after worker restore only for the captured account", async () => {
    const codex = (account: string, token: string) => runtime({ provider: "chatgpt-codex", model: "gpt-6.1", serverCompactionTokens: 150_000 }, {
      ZERO_CHATGPT_ACCESS_TOKEN: token, ZERO_CHATGPT_ACCOUNT_ID: account, ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "",
    });
    const compaction: ResponsesItem = { type: "compaction", id: "cmp_fixture", encrypted_content: "opaque-compaction-fixture" };
    const { inference } = installStreamFetch([
      reply({ type: "message", text: "Before." }, compaction, { type: "message", text: "After." }),
      responsesText("same account"), responsesText("different account"), responsesText("retention disabled"),
    ]);
    const host = codex("fixture-a", "synthetic-access-a");
    const worker = PiAiRuntime.fromPrivateWorkerBinding(host.exportPrivateWorkerBinding());
    const first = await worker.executeNative("sys", go, []);
    expect(first.stopReason).toBe("end_turn");
    expect(first.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(first.content).toEqual([{ type: "text", text: "Before." }, { type: "text", text: "After." }]);
    const assistant = JSON.parse(JSON.stringify({ role: "assistant", content: first.content, providerRaw: first.providerRaw })) as NativeMessage;
    const history = [...go, assistant, user("continue")];
    const resumed = PiAiRuntime.fromPrivateWorkerBinding(codex("fixture-a", "synthetic-access-rotated").exportPrivateWorkerBinding());
    for (const rt of [resumed, codex("fixture-b", "synthetic-access-b")]) {
      expect((await rt.executeNative("sys", history, [])).stopReason).toBe("end_turn");
    }
    process.env["ZERO_FEATURE_RETAINED_REASONING"] = "0";
    expect((await resumed.executeNative("sys", history, [])).stopReason).toBe("end_turn");
    const [firstCall, same, other, disabled] = inference();
    expect(firstCall).toMatchObject({ url: "https://chatgpt.com/backend-api/codex/responses", body: {
      store: false, context_management: [{ type: "compaction", compact_threshold: 150_000 }],
    } });
    expect(same!.headers.get("authorization")).toBe("Bearer synthetic-access-rotated");
    expect(same!.headers.get("chatgpt-account-id")).toBe("fixture-a");
    expect(same!.body!.input.map((item: { type?: string; role?: string }) => item.type ?? item.role)).toEqual(["user", "assistant", "compaction", "assistant", "user"]);
    expect(same!.body!.input[2]).toEqual(compaction);
    expect(other!.headers.get("chatgpt-account-id")).toBe("fixture-b");
    for (const call of [other!, disabled!]) expect(JSON.stringify(call.body!.input)).not.toContain(compaction.encrypted_content);
  });
});

describe("token delta forwarding", () => {
  it("forwards raw fragments to onDelta on both channels", async () => {
    installStreamFetch([reply(REASONING, { type: "message", text: "Hello world" })]);
    const deltas: Array<{ scope: string; text: string }> = [];
    await runtime().executeNative("system", go, [], { onDelta: (scope, text) => { deltas.push({ scope, text }); } });
    expect(deltas.filter((d) => d.scope === "reasoning").map((d) => d.text).join("")).toContain("I should list the directory.");
    expect(deltas.filter((d) => d.scope === "assistant_response").map((d) => d.text).join("")).toBe("Hello world");
    // Reasoning is streamed before the answer.
    expect(deltas.findIndex((d) => d.scope === "reasoning")).toBeLessThan(deltas.findIndex((d) => d.scope === "assistant_response"));
  });

  it("works with no callbacks", async () => {
    installStreamFetch([responsesText("ok")]);
    const result = await runtime().executeNative("system", go, [], {});
    expect(result.stopReason).toBe("end_turn");
    expect(result.content).toContainEqual({ type: "text", text: "ok" });
  });
});

describe("usage receipts", () => {
  async function receipt(usage: unknown): Promise<NativeRuntimeResult> {
    const omit = usage === undefined;
    const { inference } = installStreamFetch([() => responsesSse({ items: [{ type: "message", text: "Fixture completed." }], ...(omit ? { omitUsage: true } : { usage }) })]);
    const onUsage = vi.fn();
    const result = await runtime({ timeout: 1000 }).executeNative("Synthetic receipt fixture.", [user("Complete the fixture.")], [], { onUsage });
    expect(inference()).toHaveLength(1);
    expect(inference()[0]!.url).toBe("https://receipt.fixture/v1/responses");
    expect(onUsage).toHaveBeenCalledTimes(result.usage ? 1 : 0);
    return result;
  }

  it.each([undefined, {}, [], { input_tokens: 10 }, { output_tokens: 2 },
    { input_tokens: null, output_tokens: 2 }, { input_tokens: "10", output_tokens: 2 },
    { input_tokens: 10, output_tokens: -1 }, { input_tokens: 10, output_tokens: 0.5 },
    { input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: 2 }])("leaves missing or malformed Responses usage unknown: %j", async (usage) => {
    expect((await receipt(usage)).usage).toBeUndefined();
  });

  it("retains a genuine zero-count receipt", async () => {
    expect((await receipt({ input_tokens: 0, output_tokens: 0 })).usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("preserves valid bounded cache discounts", async () => {
    expect((await receipt({ input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 5 } })).usage)
      .toEqual({ inputTokens: 10, outputTokens: 2, cachedInputTokens: 5 });
  });

  it.each(["5", -1, 0.5, 11, null])("ignores invalid cache discounts conservatively: %j", async (cached) => {
    const result = await receipt({ input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: cached } });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(estimateCost(result.usage!, "gpt-4o")).toBe(estimateCost({ inputTokens: 10, outputTokens: 2 }, "gpt-4o"));
  });

  it.each(["5", 11])("Chat Completions also ignores invalid cache discounts: %j", async (cached) => {
    installStreamFetch([() => chatSse("Fixture completed.", { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: cached } })]);
    const rt = runtime({ model: "gpt-4o" }, { OPENAI_WIRE_API: "chat_completions" });
    expect((await rt.executeNative("Fixture", [user("Fixture")], [])).usage).toEqual({ inputTokens: 10, outputTokens: 2 });
  });
});

describe("native image transport", () => {
  const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
  const messages: NativeMessage[] = [{ role: "user", content: [{ type: "text", text: "Describe this" }, image] }];

  it("sends image_url parts to chat completions", async () => {
    const f = installStreamFetch([() => chatSse("image", { prompt_tokens: 1, completion_tokens: 1 })]);
    await runtime({ model: "gpt-4o" }, { OPENAI_WIRE_API: "chat_completions" }).executeNative("System", messages, []);
    const body = f.inference()[0]!.body!;
    expect(body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : [])).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${image.data}` } });
  });

  it("sends input_image parts to the Responses API", async () => {
    const f = installStreamFetch([responsesText("image")]);
    await runtime({ model: "gpt-4o" }).executeNative("System", messages, []);
    const body = f.inference()[0]!.body!;
    expect(body.input.flatMap((m: any) => m.content ?? [])).toContainEqual({ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${image.data}` });
  });
});
