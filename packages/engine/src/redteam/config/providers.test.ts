import { describe, expect, it } from "vitest";
import { PROVIDERS, PROVIDER_IDS, PROVIDER_KINDS, getProvider, parseConfigText } from "./index.js";

describe("provider registry", () => {
  it("has unique ids, valid kinds and a doc URL on https for every entry", () => {
    expect(new Set(PROVIDER_IDS).size).toBe(PROVIDERS.length);
    for (const p of PROVIDERS) {
      expect(p.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(PROVIDER_KINDS).toContain(p.kind);
      expect(new URL(p.docs).protocol).toBe("https:");
      expect(p.defaultModelEnv).toMatch(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
      if (p.apiKeyEnv) expect(p.apiKeyEnv).toMatch(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
    }
  });
  it("allows only https, or http to loopback for local servers, with no credentials, query or fragment", () => {
    for (const p of PROVIDERS) {
      if (!p.defaultBaseUrl) { expect(p.endpointEnv, p.id).toBeTruthy(); continue; }
      const url = new URL(p.defaultBaseUrl);
      expect(url.username + url.password, p.id).toBe("");
      expect(url.search + url.hash, p.id).toBe("");
      if (p.loopback) { expect(url.protocol, p.id).toBe("http:"); expect(["localhost", "127.0.0.1", "[::1]"], p.id).toContain(url.hostname); }
      else expect(url.protocol, p.id).toBe("https:");
    }
  });
  it("covers the providers the task names", () => {
    for (const id of ["openai", "azure-openai", "openrouter", "groq", "together", "fireworks", "mistral", "deepseek", "xai", "perplexity", "cerebras", "nvidia-nim", "sambanova", "huggingface-router", "deepinfra", "novita", "moonshot", "zhipu", "qwen-dashscope", "ollama", "lm-studio", "vllm", "litellm-proxy", "llama-cpp", "gemini", "cohere"]) expect(getProvider(id), id).toBeDefined();
  });
});

describe("provider in a chat target", () => {
  const parse = (target: string) => parseConfigText(`purpose: x\ntargets:\n  - ${target}\njudge: llm\n`);
  it("accepts provider with only modelEnv and fills the usual model variable otherwise", () => {
    const [a, b] = parse("{name: a, kind: chat, provider: groq, modelEnv: M}").targets.concat(parse("{name: b, kind: chat, provider: groq}").targets);
    expect(a).toMatchObject({ kind: "chat", provider: "groq", modelEnv: "M" });
    expect(a).not.toHaveProperty("endpointEnv");
    expect(b).toMatchObject({ provider: "groq", modelEnv: "GROQ_MODEL" });
  });
  it("keeps endpointEnv and apiKeyEnv overrides", () => {
    expect(parse("{name: a, kind: chat, provider: groq, modelEnv: M, endpointEnv: E, apiKeyEnv: K}").targets[0]).toMatchObject({ endpointEnv: "E", apiKeyEnv: "K" });
  });
  it("rejects an unknown provider with the valid ids", () => {
    expect(() => parse("{name: a, kind: chat, provider: nope, modelEnv: M}")).toThrow(/unknown provider 'nope'.*groq/);
  });
  it("still requires endpointEnv and modelEnv without a provider, and refuses a URL as a name", () => {
    expect(() => parse("{name: a, kind: chat, modelEnv: M}")).toThrow(/endpointEnv/);
    expect(() => parse("{name: a, kind: chat, provider: groq, endpointEnv: 'https://x.test'}")).toThrow(/NAME of an environment variable/);
  });
  it("accepts provider only on chat targets", () => {
    expect(() => parse("{name: a, kind: command, command: ./x, provider: groq}")).toThrow(/provider/);
  });
});
