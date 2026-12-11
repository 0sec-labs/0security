import { describe, expect, it } from "vitest";
import type { NativeMessage } from "../types.js";
import {
  RODER_RAW_PROVIDER_PREFIX,
  fromRoderResult,
  mapRoderStopReason,
  mapRoderUsage,
  roderRawIdentity,
  toRoderMessages,
  toRoderTools,
  type RoderTargetIdentity,
} from "./convert.js";
import type { RoderDoneEvent } from "./client.js";

const target: RoderTargetIdentity = {
  provider: "anthropic",
  api: "anthropic-messages",
  model: "claude-sonnet-4-5",
};

describe("roder convert: toRoderMessages / toRoderTools", () => {
  it("maps text, image (media_type), tool_use, and tool_result (is_error)", () => {
    const messages: NativeMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "scan it" },
          { type: "image", mediaType: "image/png", data: "QUJD", name: "shot.png" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "ok" },
          { type: "tool_use", id: "t1", name: "http", input: { url: "https://x.example.test" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true }],
      },
    ];
    const wireMsgs = toRoderMessages(messages, target);
    expect(wireMsgs).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "scan it" },
          { type: "image", media_type: "image/png", data: "QUJD", name: "shot.png" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "ok" },
          { type: "tool_use", id: "t1", name: "http", input: { url: "https://x.example.test" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true }],
      },
    ]);

    expect(
      toRoderTools([
        {
          name: "http",
          description: "fetch",
          input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
        },
      ]),
    ).toEqual([
      {
        name: "http",
        description: "fetch",
        input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      },
    ]);
  });
});

describe("roder convert: fromRoderResult + providerRaw validation", () => {
  const doneWithThinking: RoderDoneEvent = {
    id: "req-1",
    type: "done",
    content: [
      { type: "text", text: "probing" },
      { type: "tool_use", id: "c1", name: "http", input: { url: "https://x.example.test" } },
    ],
    stop_reason: "tool_use",
    usage: {
      input_tokens: 130,
      output_tokens: 15,
      cached_input_tokens: 100,
      cache_write_tokens: 20,
    },
    provider_raw: {
      provider: "anthropic",
      model: target.model,
      wire_api: target.api,
      output: [
        { type: "thinking", thinking: "plan the probe", signature: "sig-1" },
        { type: "text", text: "probing" },
        { type: "tool_use", id: "c1", name: "http", input: { url: "https://x.example.test" } },
      ],
    },
    duration_ms: 42,
  };

  it("produces roder:-prefixed providerRaw and preserves it across matching JSON round-trips", () => {
    const out = fromRoderResult(doneWithThinking, target);
    expect(out.stopReason).toBe("tool_use");
    expect(out.content).toEqual([
      { type: "text", text: "probing" },
      { type: "tool_use", id: "c1", name: "http", input: { url: "https://x.example.test" } },
    ]);
    expect(out.usage).toEqual({
      inputTokens: 130,
      outputTokens: 15,
      cachedInputTokens: 100,
      cacheWriteTokens: 20,
    });
    expect(out.providerRaw).toMatchObject({
      ...roderRawIdentity(target),
      provider: `${RODER_RAW_PROVIDER_PREFIX}${target.provider}`,
    });

    const persisted = JSON.parse(
      JSON.stringify({ role: "assistant", content: out.content, providerRaw: out.providerRaw }),
    ) as NativeMessage;
    const wire = toRoderMessages([persisted], target);
    expect(wire[0]?.provider_raw).toEqual({
      provider: target.provider,
      model: target.model,
      wire_api: target.api,
      output: doneWithThinking.provider_raw!.output,
    });
  });

  it("drops providerRaw on model switch or wire mismatch", () => {
    const out = fromRoderResult(doneWithThinking, target);
    const msg: NativeMessage = { role: "assistant", content: out.content, providerRaw: out.providerRaw };
    expect(toRoderMessages([msg], { ...target, model: "claude-opus-4-5" })[0]?.provider_raw).toBeUndefined();
    expect(toRoderMessages([msg], { ...target, api: "openai-responses" })[0]?.provider_raw).toBeUndefined();
  });

  it("drops providerRaw when text or tool_use ids were edited (compaction safe)", () => {
    const out = fromRoderResult(doneWithThinking, target);
    const editedText: NativeMessage = {
      role: "assistant",
      content: out.content.map((b) => (b.type === "text" ? { ...b, text: "compacted" } : b)),
      providerRaw: out.providerRaw,
    };
    expect(toRoderMessages([editedText], target)[0]?.provider_raw).toBeUndefined();

    const editedToolId: NativeMessage = {
      role: "assistant",
      content: out.content.map((b) => (b.type === "tool_use" ? { ...b, id: "c2" } : b)),
      providerRaw: out.providerRaw,
    };
    expect(toRoderMessages([editedToolId], target)[0]?.provider_raw).toBeUndefined();
  });

  it("ignores foreign providerRaw sidecars (pi-ai: and bare openai)", () => {
    const piSidecar: NativeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      providerRaw: {
        provider: "pi-ai:anthropic",
        model: target.model,
        wireApi: target.api,
        output: [{ type: "text", text: "hi" }],
      },
    };
    expect(toRoderMessages([piSidecar], target)[0]?.provider_raw).toBeUndefined();

    const bareOpenAiSidecar: NativeMessage = {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      providerRaw: {
        provider: "openai",
        model: "gpt-5",
        wireApi: "responses",
        output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "hi" }] }],
      },
    };
    expect(
      toRoderMessages([bareOpenAiSidecar], { provider: "openai", api: "openai-responses", model: "gpt-5" })[0]
        ?.provider_raw,
    ).toBeUndefined();
  });

  it("validates OpenAI Responses and Google Gemini providerRaw shapes including gemini_call_{n}", () => {
    const responsesTarget: RoderTargetIdentity = {
      provider: "openai",
      api: "openai-responses",
      model: "gpt-6-luna",
    };
    const responsesMsg: NativeMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "ok" },
        { type: "tool_use", id: "call_1", name: "echo", input: {} },
      ],
      providerRaw: {
        ...roderRawIdentity(responsesTarget),
        output: [
          { type: "reasoning", id: "rs_1" },
          { type: "message", content: [{ type: "output_text", text: "ok" }] },
          { type: "function_call", call_id: "call_1", name: "echo", arguments: "{}" },
        ],
      },
    };
    expect(toRoderMessages([responsesMsg], responsesTarget)[0]?.provider_raw).toBeDefined();

    const geminiTarget: RoderTargetIdentity = {
      provider: "google",
      api: "google-generative-ai",
      model: "gemini-2.5-pro",
    };
    const geminiMsg: NativeMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "ok" },
        { type: "tool_use", id: "g_1", name: "echo", input: {} },
      ],
      providerRaw: {
        ...roderRawIdentity(geminiTarget),
        output: [
          { thought: true, text: "hmm" },
          { text: "ok" },
          { functionCall: { id: "g_1", name: "echo", args: {} } },
        ],
      },
    };
    expect(toRoderMessages([geminiMsg], geminiTarget)[0]?.provider_raw).toBeDefined();

    // Synthesize gemini_call_{n} when Gemini functionCall omits id (preserving thoughtSignature).
    const geminiOmittedIdMsg: NativeMessage = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "gemini_call_1", name: "read_file", input: { path: "a.ts" } },
        { type: "tool_use", id: "explicit_2", name: "echo", input: { text: "hi" } },
        { type: "tool_use", id: "gemini_call_3", name: "grep", input: { q: "x" } },
      ],
      providerRaw: {
        ...roderRawIdentity(geminiTarget),
        output: [
          { thoughtSignature: "sig_abc123", functionCall: { name: "read_file", args: { path: "a.ts" } } },
          { functionCall: { id: "explicit_2", name: "echo", args: { text: "hi" } } },
          { functionCall: { id: "", name: "grep", args: { q: "x" } } },
        ],
      },
    };
    const replayedGemini = toRoderMessages([geminiOmittedIdMsg], geminiTarget)[0]?.provider_raw;
    expect(replayedGemini).toBeDefined();
    expect(replayedGemini?.output[0]).toMatchObject({ thoughtSignature: "sig_abc123" });
  });
});

describe("roder usage and stopReason mapping", () => {
  it("maps pre-normalized total inputTokens and optional cache fields", () => {
    expect(
      mapRoderUsage({
        input_tokens: 130,
        output_tokens: 4,
        cached_input_tokens: 100,
        cache_write_tokens: 20,
      }),
    ).toEqual({
      inputTokens: 130,
      outputTokens: 4,
      cachedInputTokens: 100,
      cacheWriteTokens: 20,
    });
    expect(
      mapRoderUsage({
        input_tokens: 7,
        output_tokens: 1,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
      }),
    ).toEqual({ inputTokens: 7, outputTokens: 1 });
  });

  it("maps stop reasons into NativeRuntimeResult taxonomy", () => {
    expect(mapRoderStopReason("end_turn", false)).toBe("end_turn");
    expect(mapRoderStopReason("end_turn", true)).toBe("tool_use");
    expect(mapRoderStopReason("tool_use", true)).toBe("tool_use");
    expect(mapRoderStopReason("max_tokens", false)).toBe("max_tokens");
    expect(mapRoderStopReason("error", false)).toBe("error");
  });
});
