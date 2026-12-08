/**
 * Threads saved by the pre-pi-ai runtime carry `providerRaw` as `{provider, model, wireApi, output}` with the provider's
 * raw items. Resuming them must work on every wire and keep the tool-use history; Responses reasoning (encrypted
 * content) and signed Anthropic thinking are replayed only for the exact provider + model + wire they came from.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { PiAiRuntime } from "./runtime.js";
import { toPiContext, type PiTargetIdentity } from "./convert.js";
import { installStreamFetch, messagesSse, responsesText } from "./stream-fixtures.js";
import type { NativeMessage } from "../types.js";

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const result = (id: string, content = "ok"): NativeMessage => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const quiet = { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_CODEX_AUTH_JSON_PATH: "/tmp/0-legacy-raw-no-auth.json" };

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|AZURE_OPENAI)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_)/.test(k)) delete process.env[k];
  process.env["ZERO_LLM_SHARED_DISPATCHER"] = "1";
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

// ── OpenAI Responses (legacy items, native tool id = call_id) ───────────────
const legacyResponsesTurn = (over: Partial<NonNullable<NativeMessage["providerRaw"]>> = {}): NativeMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "listing" }, { type: "tool_use", id: "call_1", name: "list_dir", input: { path: "." } }],
  providerRaw: {
    provider: "openai", model: "gpt-5.5", wireApi: "responses",
    output: [
      { type: "reasoning", id: "rs_abc", encrypted_content: "gAAAA-legacy-blob", summary: [{ type: "summary_text", text: "think" }] },
      { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "listing", annotations: [] }] },
      { type: "function_call", id: "fc_9", call_id: "call_1", name: "list_dir", arguments: "{\"path\":\".\"}", status: "completed" },
    ],
    ...over,
  },
});

describe("legacy providerRaw: Responses", () => {
  async function resume(turn: NativeMessage, model = "gpt-5.5", provider: "openai" | "azure" = "openai"): Promise<Array<Record<string, any>>> {
    const { inference } = installStreamFetch([responsesText("done")]);
    const env = provider === "openai"
      ? { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://legacy.fixture/v1", OPENAI_WIRE_API: "responses" }
      : { AZURE_OPENAI_API_KEY: "k", AZURE_OPENAI_BASE_URL: "https://legacy.fixture/openai/v1", AZURE_OPENAI_WIRE_API: "responses" };
    const r = await new PiAiRuntime({ type: "api", timeout: 5000, provider, model, env: { ...quiet, ...env } })
      .executeNative("sys", [user("go"), turn, result("call_1")], []);
    expect(r.error).toBeUndefined();
    return inference()[0]!.body!.input as Array<Record<string, any>>;
  }

  it("replays the encrypted reasoning item right before its call and pairs the output", async () => {
    const input = await resume(legacyResponsesTurn());
    const i = input.findIndex((x) => x.type === "reasoning");
    expect(input[i]).toMatchObject({ id: "rs_abc", encrypted_content: "gAAAA-legacy-blob" });
    expect(input.find((x) => x.type === "function_call")).toMatchObject({ id: "fc_9", call_id: "call_1", name: "list_dir" });
    expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "ok" });
    expect(input.filter((x) => x.type === "function_call")).toHaveLength(1);
  });

  it("drops the reasoning but keeps the tool history for another model or provider", async () => {
    for (const input of [await resume(legacyResponsesTurn(), "gpt-5.5-mini"), await resume(legacyResponsesTurn(), "gpt-5.5", "azure")]) {
      expect(JSON.stringify(input)).not.toContain("gAAAA-legacy-blob");
      expect(input.find((x) => x.type === "function_call")).toMatchObject({ call_id: "call_1", name: "list_dir" });
      expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_1" });
    }
  });

  it("falls back when the sidecar disagrees with the visible turn or is malformed", async () => {
    const edited = legacyResponsesTurn(); edited.content = [{ type: "text", text: "edited" }, edited.content[1]!];
    const malformed = legacyResponsesTurn({ output: [{ type: "reasoning" }, 7 as never] });
    for (const turn of [edited, malformed]) {
      const input = await resume(turn);
      expect(JSON.stringify(input)).not.toContain("gAAAA-legacy-blob");
      expect(input.find((x) => x.type === "function_call")).toMatchObject({ call_id: "call_1" });
    }
  });
});

// ── Anthropic (legacy raw content blocks) ───────────────────────────────────
describe("legacy providerRaw: Anthropic", () => {
  const turn = (): NativeMessage => ({
    role: "assistant",
    content: [{ type: "text", text: "probing" }, { type: "tool_use", id: "toolu_1", name: "http", input: { url: "https://x" } }],
    providerRaw: { provider: "anthropic", model: "claude-opus-4-8", wireApi: "anthropic_messages", output: [
      { type: "thinking", thinking: "plan", signature: "legacy-signature" },
      { type: "redacted_thinking", data: "legacy-redacted" },
      { type: "text", text: "probing" },
      { type: "tool_use", id: "toolu_1", name: "http", input: { url: "https://x" } },
    ] },
  });
  const run = async (model: string, t: NativeMessage) => {
    const { inference } = installStreamFetch([() => messagesSse([{ type: "text", text: "done" }], "end_turn", { input_tokens: 3, output_tokens: 1 })]);
    const r = await new PiAiRuntime({ type: "api", timeout: 5000, provider: "anthropic", model, env: { ...quiet, ANTHROPIC_API_KEY: "k" } })
      .executeNative("S", [user("go"), t, result("toolu_1")], []);
    expect(r.error).toBeUndefined();
    return (inference()[0]!.body!.messages as Array<{ role: string; content: any[] }>)[1]!;
  };

  it("replays signed and redacted thinking ahead of the tool call", async () => {
    const a = await run("claude-opus-4-8", turn());
    expect(a.content.find((b) => b.type === "thinking")).toMatchObject({ thinking: "plan", signature: "legacy-signature" });
    expect(a.content.find((b) => b.type === "redacted_thinking")).toEqual({ type: "redacted_thinking", data: "legacy-redacted" });
    expect(a.content.at(-1)).toMatchObject({ type: "tool_use", id: "toolu_1", name: "http" });
  });

  it("keeps the tool history and drops the thinking on another model", async () => {
    const a = await run("claude-sonnet-4-5", turn());
    expect(JSON.stringify(a.content)).not.toContain("legacy-signature");
    expect(a.content.at(-1)).toMatchObject({ type: "tool_use", id: "toolu_1" });
  });
});

// ── Google (legacy raw parts are not converted; history stays) ──────────────
describe("legacy providerRaw: Google", () => {
  it("rebuilds the turn from visible blocks without error", () => {
    const target: PiTargetIdentity = { provider: "google", api: "google-generative-ai", model: "gemini-3.8-flash" };
    const msg: NativeMessage = {
      role: "assistant",
      content: [{ type: "tool_use", id: "g1", name: "http", input: { url: "https://x" } }],
      providerRaw: { provider: "google", model: "gemini-3.8-flash", wireApi: "google_generate_content", output: [{ functionCall: { name: "http", args: { url: "https://x" } }, thoughtSignature: "sig" }] },
    };
    const ctx = toPiContext("", [user("go"), msg, result("g1")], [], target);
    expect(ctx.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
    expect((ctx.messages[1] as AssistantMessage).content).toEqual([{ type: "toolCall", id: "g1", name: "http", arguments: { url: "https://x" } }]);
  });
});
