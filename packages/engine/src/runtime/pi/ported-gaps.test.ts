/**
 * Behaviours of the removed legacy client that had no pi-ai test yet: callback-only usage on the non-streaming JSON
 * wires, the reasoning-model output cap, and the reasoning-summary fallback for onThinking. Provider mocked at the
 * HTTP boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiAiRuntime } from "./runtime.js";
import { installFetch, json, user } from "./wire-fixtures.js";
import { installStreamFetch, responsesText, sseData } from "./stream-fixtures.js";

const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/_API_KEY$|_BASE_URL$|^OPENAI_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|MAX_COMPLETION)/.test(k)) delete process.env[k];
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-ported-gaps-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

const cfg = (provider: string, model: string, env: Record<string, string>) =>
  new PiAiRuntime({ type: "api", timeout: 5000, provider: provider as never, model, env: { ZERO_LLM_FALLBACK: "", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ...env } });

describe("onUsage on the non-streaming JSON wires", () => {
  it("reaches callback-only consumers for chat completions (qwen)", async () => {
    installFetch([() => json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10 } })]);
    const usage: unknown[] = [];
    await cfg("qwen", "qwen3.8-max", { QWEN_API_KEY: "k" }).executeNative("sys", [user("go")], [], { onUsage: (u) => usage.push(u) });
    expect(usage).toEqual([{ inputTokens: 30, outputTokens: 10 }]);
  });

  it("reaches callback-only consumers for the Anthropic JSON wire (kimi)", async () => {
    installFetch([() => json({ id: "m", type: "message", role: "assistant", model: "k3", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 41, output_tokens: 9 } })]);
    const usage: unknown[] = [];
    await cfg("kimi", "k3", { KIMI_API_KEY: "k" }).executeNative("sys", [user("go")], [], { onUsage: (u) => usage.push(u) });
    expect(usage).toEqual([{ inputTokens: 41, outputTokens: 9 }]);
  });
});

describe("reasoning-model output cap", () => {
  it("completes gpt-6-astra (served on Responses) with a positive output cap and no legacy max_tokens", async () => {
    const { inference } = installStreamFetch([responsesText("Astra completed")]);
    const rt = cfg("openai", "gpt-6-astra", { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://astra.fixture/v1", OPENAI_WIRE_API: "chat_completions" });
    const native = await rt.executeNative("system", [user("hello")], []);
    expect(native.content).toContainEqual({ type: "text", text: "Astra completed" });
    const body = inference()[0]!.body!;
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(body.max_output_tokens).toBeGreaterThan(0);
    expect((await rt.execute("hello")).output).toContain("Astra completed");
  });
});

describe("Responses reasoning summary without summary deltas", () => {
  it("falls back to the finished reasoning item for onThinking", async () => {
    const item = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Considered the options." }] };
    installStreamFetch([() => sseData([
      { type: "response.created", response: { id: "r", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_item.done", output_index: 1, item: { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] } },
      { type: "response.completed", response: { id: "r", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1 } } },
    ])]);
    const thinking: string[] = [];
    await cfg("openai", "gpt-5.5", { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://r.fixture/v1", OPENAI_WIRE_API: "responses" })
      .executeNative("sys", [user("go")], [], { onThinking: (t) => thinking.push(t) });
    expect(thinking.join(" ")).toContain("Considered the options.");
  });
});
