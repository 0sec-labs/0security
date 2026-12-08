/**
 * `~/.codex/config.toml` parsing: `model_reasoning_effort` is read from the section it belongs to.
 *
 * The regex used to be unscoped while every sibling was scoped to `[model_providers.azure]`, so it matched the first
 * occurrence ANYWHERE in the file (a plugin section's effort could reach every Responses-path scan). The detection
 * is shared by the pi-ai runtime route, so the scoping is checked on the detection and on the resulting pi route.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiAiRuntime } from "./runtime.js";
import { detectProvider } from "../providers/provider-detect.js";

/** Point HOME at a throwaway dir holding just this config.toml. */
function withCodexConfig(toml: string): string {
  const home = mkdtempSync(join(tmpdir(), "0-codex-config-"));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), toml);
  return home;
}

const AZURE_SECTION = [
  "",
  "[model_providers.azure]",
  'base_url = "https://example.openai.azure.com/openai/v1"',
  'wire_api = "responses"',
  'model = "gpt-5.6-sol"',
].join("\n");

const PLUGIN_SECTION = [
  "",
  '[plugins."github@openai-curated"]',
  'model_reasoning_effort = "high"',
].join("\n");

describe("model_reasoning_effort scoping in ~/.codex/config.toml", () => {
  const homes: string[] = [];

  /** Detected effort, and the effort that reaches the Azure Responses request body. */
  async function effortFor(toml: string): Promise<{ detected: string | undefined; wire: string | undefined }> {
    const home = withCodexConfig(toml);
    homes.push(home);
    vi.stubEnv("HOME", home);
    const detected = detectProvider(undefined, undefined, process.env).reasoningEffort;
    let body: Record<string, any> = {};
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      const message = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
      const events = [
        { type: "response.created", response: { id: "r1", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1 } } },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const rt = new PiAiRuntime({ type: "api", timeout: 5000 });
    const result = await rt.executeNative("", [{ role: "user", content: [{ type: "text", text: "hi" }] }], []);
    expect(result.error).toBeUndefined();
    return { detected, wire: body.reasoning?.effort };
  }

  beforeEach(() => {
    // Azure must win provider detection, and nothing may pre-empt the file. DeepSeek is checked before azure in the
    // env-priority chain; a shell that exports it would silently pre-empt azure, so the test must be hermetic.
    for (const key of [
      "ZERO_REASONING_EFFORT", "ZERO_MODEL", "ZERO_CHATGPT_ACCESS_TOKEN", "ZERO_CHATGPT_OAUTH_REFRESH_TOKEN", "ZERO_SELECTED_PROVIDER",
      "ZERO_FORCE_PROVIDER", "ANTHROPIC_API_KEY", "Z_AI_API_KEY", "KIMI_API_KEY", "QWEN_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "AZURE_OPENAI_WIRE_API", "AZURE_OPENAI_BASE_URL", "OPENAI_BASE_URL",
    ]) vi.stubEnv(key, undefined);
    vi.stubEnv("AZURE_OPENAI_API_KEY", "azure-test-key");
    vi.stubEnv("ZERO_SUPPRESS_PROVIDER_STARTUP_LOG", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it("uses the Azure config endpoint for an explicit discovery provider without selecting a deployment", () => {
    const home = withCodexConfig(['model_provider = "azure"', AZURE_SECTION].join("\n"));
    homes.push(home);
    vi.stubEnv("HOME", home);
    const runtime = new PiAiRuntime({ type: "api", timeout: 5000, provider: "azure", model: "probe" });
    expect(runtime.workbenchBrokerRoute()).toEqual({ baseUrl: "https://example.openai.azure.com/openai/v1", wireApi: "responses" });
  });

  it("takes the top-level value, not a plugin section's", async () => {
    const { detected, wire } = await effortFor(['model_reasoning_effort = "medium"', 'model_provider = "azure"', AZURE_SECTION, PLUGIN_SECTION].join("\n"));
    expect(detected).toBe("medium");
    expect(wire).toBe("medium");
  });

  it("prefers the azure section over the top level", async () => {
    const { detected, wire } = await effortFor(
      ['model_reasoning_effort = "medium"', 'model_provider = "azure"', AZURE_SECTION, 'model_reasoning_effort = "low"', PLUGIN_SECTION].join("\n"),
    );
    expect(detected).toBe("low");
    expect(wire).toBe("low");
  });

  it("ignores a plugin section's value entirely when nothing else sets one", async () => {
    const { detected, wire } = await effortFor(['model_provider = "azure"', AZURE_SECTION, PLUGIN_SECTION].join("\n"));
    expect(detected).toBeUndefined();
    expect(wire).not.toBe("high");
  });
});
