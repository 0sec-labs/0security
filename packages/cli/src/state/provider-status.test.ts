import { describe, expect, it } from "vitest";

import { PROVIDERS, isProviderConfigured, providerStates, providerSupportsMethod } from "./provider-status.js";

/** No env at all — the state of a fresh container. */
const EMPTY: Record<string, string | undefined> = {};

function stateFor(id: string, env: Record<string, string | undefined>) {
  const state = providerStates(env).find((candidate) => candidate.id === id);
  if (!state) throw new Error(`no provider "${id}" in PROVIDERS`);
  return state;
}

describe("PROVIDERS", () => {
  it("gives every provider an id, a label, credentials, and a hint", () => {
    expect(PROVIDERS.length).toBeGreaterThan(0);
    for (const provider of PROVIDERS) {
      expect(provider.id.length).toBeGreaterThan(0);
      expect(provider.label.length).toBeGreaterThan(0);
      // A provider with no env var must document the file it reads instead,
      // or the picker has no way to tell an operator how to turn it on.
      expect(provider.envVars.length > 0 || (provider.fileSource ?? "").length > 0).toBe(true);
      expect(provider.hint.length).toBeGreaterThan(0);
    }
  });

  it("uses unique ids", () => {
    expect(new Set(PROVIDERS.map((provider) => provider.id)).size).toBe(PROVIDERS.length);
  });

  it("names the variable it wants in the hint, so the hint is actionable", () => {
    for (const provider of PROVIDERS) {
      const named = provider.id === "chatgpt-plan" || provider.envVars.some((name) => provider.hint.includes(name));
      // chatgpt-codex is allowed to point at `codex login` instead, but it
      // still names one of its tokens.
      expect(named).toBe(true);
    }
  });

  it("gives every provider at least one authentication method", () => {
    for (const provider of PROVIDERS) {
      expect(provider.methods.length).toBeGreaterThan(0);
      for (const method of provider.methods) {
        expect(["api-key", "oauth", "aws-chain"]).toContain(method);
      }
    }
  });

  it("derives the scalar `auth` from the first (most-preferred) method", () => {
    for (const provider of PROVIDERS) {
      expect(provider.auth).toBe(provider.methods[0]);
    }
  });

  it("models chatgpt-codex as OAuth-only, xai/kimi/openrouter as OAuth+API-key, and the rest as API key", () => {
    // The scope decision: chatgpt-codex is OAuth-only. xai and
    // kimi gained a device-code OAuth flow, and openrouter a PKCE browser flow,
    // but all three keep a pasted API key as a secondary method (OAuth is
    // preferred, so it leads `methods`). Anthropic OAuth is deferred, so
    // anthropic — and every other provider — stays api-key only.
    const byId = new Map(PROVIDERS.map((provider) => [provider.id, provider]));
    expect(byId.get("chatgpt-codex")?.methods).toEqual(["oauth"]);
    expect(byId.has("copilot") || byId.has("google") || byId.has("cline")).toBe(false);
    expect(byId.get("xai")?.methods).toEqual(["oauth", "api-key"]);
    expect(byId.get("kimi")?.methods).toEqual(["oauth", "api-key"]);
    expect(byId.get("openrouter")?.methods).toEqual(["oauth", "api-key"]);
    expect(byId.get("anthropic")?.methods).toEqual(["api-key"]);
    const oauthCapable = new Set(["chatgpt-plan", "chatgpt-codex", "xai", "kimi", "openrouter"]);
    for (const provider of PROVIDERS) {
      if (oauthCapable.has(provider.id)) continue;
      if (provider.id === "bedrock") { expect(provider.methods).toEqual(["aws-chain"]); continue; }
      expect(provider.methods).toEqual(["api-key"]);
    }
  });

  it("does not offer native ChatGPT credentials as an API key or read unrelated env credentials", () => {
    expect(providerSupportsMethod("chatgpt-plan", "oauth")).toBe(true);
    expect(providerSupportsMethod("chatgpt-plan", "api-key")).toBe(false);
    expect(stateFor("chatgpt-plan", { OPENAI_API_KEY: "key", ZERO_CHATGPT_ACCESS_TOKEN: "legacy" }).configured).toBe(false);
  });

  it("retains existing Kimi credentials when new browser sign-in is unavailable", () => {
    expect(stateFor("kimi", { KIMI_API_KEY: "existing-access-token" }).configured).toBe(true);
    expect(stateFor("kimi", { ZERO_KIMI_OAUTH_REFRESH_TOKEN: "existing-refresh" }).configured).toBe(true);
  });

  it("answers providerSupportsMethod for known and unknown ids", () => {
    expect(providerSupportsMethod("chatgpt-codex", "oauth")).toBe(true);
    expect(providerSupportsMethod("chatgpt-codex", "api-key")).toBe(false);
    expect(providerSupportsMethod("anthropic", "api-key")).toBe(true);
    expect(providerSupportsMethod("anthropic", "oauth")).toBe(false);
    expect(providerSupportsMethod("google", "oauth")).toBe(false);
    expect(providerSupportsMethod("copilot", "oauth")).toBe(false);
    expect(providerSupportsMethod("", "oauth")).toBe(false);
  });

  it("covers exactly the providers the runtime can detect", () => {
    // Mirrors the ApiProvider union + VALID_PROVIDERS table in
    // packages/engine/src/runtime/providers/fallback.ts. A drift here
    // means the picker is lying about what the machine can reach.
    expect(PROVIDERS.map((provider) => provider.id).sort()).toEqual(
      [
        "aiapi-network",
        "voight",
        "anthropic",
        "azure",
        "bedrock",
        "chatgpt-codex",
        "chatgpt-plan",
        "deepseek",
        "gmi",
        "kimi",
        "openai",
        "opencode",
        "openrouter",
        "qwen",
        "together",
        "xai",
        "z-ai",
      ].sort(),
    );
  });
});

describe("Together AI provider", () => {
  it("is an API-key provider read from TOGETHER_API_KEY, with an actionable hint", () => {
    const together = PROVIDERS.find((provider) => provider.id === "together");
    expect(together).toMatchObject({ label: "Together AI", methods: ["api-key"], auth: "api-key", envVars: ["TOGETHER_API_KEY"] });
    expect(together?.hint).toContain("TOGETHER_API_KEY");
    expect(together?.hint).toContain("TOGETHER_BASE_URL");
  });

  it("is configured only by its own non-blank key", () => {
    expect(isProviderConfigured("together", { TOGETHER_API_KEY: "synthetic-together-key" })).toBe(true);
    expect(isProviderConfigured("together", { TOGETHER_API_KEY: "   " })).toBe(false);
    expect(isProviderConfigured("together", { OPENAI_API_KEY: "synthetic-other-key", XAI_API_KEY: "synthetic-other-key" })).toBe(false);
    expect(isProviderConfigured("openai", { TOGETHER_API_KEY: "synthetic-together-key" })).toBe(false);
  });
});

describe("AI API (aiapi.network) provider", () => {
  it("is an API-key provider read only from AIAPI_NETWORK_API_KEY", () => {
    expect(PROVIDERS.find((provider) => provider.id === "aiapi-network"))
      .toMatchObject({ label: "AI API (aiapi.network)", methods: ["api-key"], auth: "api-key", envVars: ["AIAPI_NETWORK_API_KEY"] });
    expect(isProviderConfigured("aiapi-network", { AIAPI_NETWORK_API_KEY: "synthetic-key" })).toBe(true);
    expect(isProviderConfigured("aiapi-network", { OPENAI_API_KEY: "synthetic-other-key" })).toBe(false);
    expect(isProviderConfigured("openai", { AIAPI_NETWORK_API_KEY: "synthetic-key" })).toBe(false);
  });
});

describe("Voight provider", () => {
  it("is an API-key provider read only from VOIGHT_API_KEY", () => {
    expect(PROVIDERS.find((provider) => provider.id === "voight"))
      .toMatchObject({ label: "Voight", methods: ["api-key"], auth: "api-key", envVars: ["VOIGHT_API_KEY"] });
    expect(isProviderConfigured("voight", { VOIGHT_API_KEY: "synthetic-key" })).toBe(true);
    expect(isProviderConfigured("voight", { OPENAI_API_KEY: "synthetic-other-key" })).toBe(false);
    expect(isProviderConfigured("openai", { VOIGHT_API_KEY: "synthetic-key" })).toBe(false);
  });
});

describe("GMI Cloud provider", () => {
  it("is an API-key provider read from GMI_API_KEY, with an actionable hint", () => {
    const gmi = PROVIDERS.find((provider) => provider.id === "gmi");
    expect(gmi).toMatchObject({ label: "GMI Cloud", methods: ["api-key"], auth: "api-key", envVars: ["GMI_API_KEY"] });
    expect(gmi?.hint).toContain("GMI_API_KEY");
    expect(gmi?.hint).toContain("GMI_BASE_URL");
  });

  it("is configured only by its own non-blank key", () => {
    expect(isProviderConfigured("gmi", { GMI_API_KEY: "synthetic-gmi-key" })).toBe(true);
    expect(isProviderConfigured("gmi", { GMI_API_KEY: "   " })).toBe(false);
    expect(isProviderConfigured("gmi", { OPENAI_API_KEY: "synthetic-other-key", TOGETHER_API_KEY: "synthetic-other-key" })).toBe(false);
    expect(isProviderConfigured("openai", { GMI_API_KEY: "synthetic-gmi-key" })).toBe(false);
  });
});

describe("providerStates", () => {
  it("marks nothing configured under an empty environment", () => {
    const states = providerStates(EMPTY);
    expect(states).toHaveLength(PROVIDERS.length);
    expect(states.every((state) => state.configured === false)).toBe(true);
    expect(states.every((state) => state.via === undefined)).toBe(true);
  });

  it("configures exactly the provider whose var is set, and reports it in `via`", () => {
    const states = providerStates({ ANTHROPIC_API_KEY: "sk-ant-real" });
    const configured = states.filter((state) => state.configured);
    expect(configured).toHaveLength(1);
    expect(configured[0]?.id).toBe("anthropic");
    expect(configured[0]?.via).toBe("ANTHROPIC_API_KEY");
  });

  it("does not confuse the lookalike Azure and OpenAI keys", () => {
    // AZURE_OPENAI_API_KEY contains "OPENAI_API_KEY" as a substring; a
    // prefix/contains match here would light up the wrong provider.
    const states = providerStates({ AZURE_OPENAI_API_KEY: "azure-key" });
    expect(stateFor("azure", { AZURE_OPENAI_API_KEY: "azure-key" }).configured).toBe(true);
    expect(states.find((state) => state.id === "openai")?.configured).toBe(false);
  });

  it("treats an empty-string value as unconfigured", () => {
    // `export OPENAI_API_KEY=` in a profile leaves the name present.
    expect(stateFor("openai", { OPENAI_API_KEY: "" }).configured).toBe(false);
    expect(stateFor("openai", { OPENAI_API_KEY: "" }).via).toBeUndefined();
  });

  it("treats a whitespace-only value as unconfigured", () => {
    expect(stateFor("openai", { OPENAI_API_KEY: "   " }).configured).toBe(false);
    expect(stateFor("xai", { XAI_API_KEY: "\n" }).configured).toBe(false);
    expect(stateFor("kimi", { KIMI_API_KEY: "\t \n" }).configured).toBe(false);
  });

  it("accepts a value that merely has surrounding whitespace", () => {
    const state = stateFor("z-ai", { Z_AI_API_KEY: "  zk-real  " });
    expect(state.configured).toBe(true);
    expect(state.via).toBe("Z_AI_API_KEY");
  });

  it("is satisfied by EITHER of a multi-var provider's accepted vars", () => {
    const viaAccess = stateFor("chatgpt-codex", { "ZERO_CHATGPT_ACCESS_TOKEN": "at-1" });
    expect(viaAccess.configured).toBe(true);
    expect(viaAccess.via).toBe("ZERO_CHATGPT_ACCESS_TOKEN");

    const viaRefresh = stateFor("chatgpt-codex", { "ZERO_CHATGPT_OAUTH_REFRESH_TOKEN": "rt-1" });
    expect(viaRefresh.configured).toBe(true);
    expect(viaRefresh.via).toBe("ZERO_CHATGPT_OAUTH_REFRESH_TOKEN");
  });

  it("reports the most-preferred var in `via` when several are set", () => {
    const state = stateFor("chatgpt-codex", {
      "ZERO_CHATGPT_ACCESS_TOKEN": "at-1",
      "ZERO_CHATGPT_OAUTH_REFRESH_TOKEN": "rt-1",
    });
    expect(state.via).toBe(PROVIDERS.find((provider) => provider.id === "chatgpt-codex")?.envVars[0]);
    expect(state.via).toBe("ZERO_CHATGPT_ACCESS_TOKEN");
  });

  it("skips a blank preferred var and falls through to the next one", () => {
    const state = stateFor("chatgpt-codex", {
      "ZERO_CHATGPT_ACCESS_TOKEN": "  ",
      "ZERO_CHATGPT_OAUTH_REFRESH_TOKEN": "rt-1",
    });
    expect(state.configured).toBe(true);
    expect(state.via).toBe("ZERO_CHATGPT_OAUTH_REFRESH_TOKEN");
  });

  it("counts AZURE_OPENAI_AUTH only when it selects Entra ID", () => {
      expect(stateFor("azure", { AZURE_OPENAI_AUTH: "entra" })).toMatchObject({ configured: true, via: "AZURE_OPENAI_AUTH" });
      expect(stateFor("azure", { AZURE_OPENAI_AUTH: "key" }).configured).toBe(false);
    });

    it("configures each provider from its own documented var", () => {
    for (const provider of PROVIDERS) {
      if (provider.id === "bedrock") continue; // AWS chain sources have paired fields and do not all authenticate individually.
      for (const name of provider.envVars) {
        const state = stateFor(provider.id, { [name]: name === "AZURE_OPENAI_AUTH" ? "entra" : "value" });
        expect(state.configured).toBe(true);
        expect(state.via).toBe(name);
      }
    }
  });

  it("does not mutate the env object it is given", () => {
    const env: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "sk-ant", NOISE: "keep" };
    const snapshot = JSON.stringify(env);
    providerStates(env);
    expect(JSON.stringify(env)).toBe(snapshot);
    expect(Object.keys(env)).toEqual(["ANTHROPIC_API_KEY", "NOISE"]);
  });

  it("does not let a caller mutate PROVIDERS through a returned state", () => {
    const state = stateFor("anthropic", EMPTY);
    state.label = "tampered";
    expect(PROVIDERS.find((provider) => provider.id === "anthropic")?.label).toBe("Anthropic");
  });
});

describe("isProviderConfigured", () => {
  it("answers for a known provider", () => {
    expect(isProviderConfigured("qwen", { QWEN_API_KEY: "qk" })).toBe(true);
    expect(isProviderConfigured("qwen", EMPTY)).toBe(false);
    expect(isProviderConfigured("qwen", { QWEN_API_KEY: " " })).toBe(false);
  });

  it("returns false for an unknown id instead of throwing", () => {
    // The model catalog carries vendors with no direct runtime path.
    for (const id of ["meta", "mistral", "unknown", "", "ANTHROPIC"]) {
      expect(isProviderConfigured(id, { ANTHROPIC_API_KEY: "sk-ant" })).toBe(false);
    }
  });

  it("agrees with providerStates for every provider", () => {
    const env = { ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "", XAI_API_KEY: "xk" };
    for (const state of providerStates(env)) {
      expect(isProviderConfigured(state.id, env)).toBe(state.configured);
    }
  });
});


describe("Bedrock host identity", () => {
  it("requires a credential-chain signal and never treats a partial access key as usable", () => {
    expect(isProviderConfigured("bedrock", {})).toBe(false);
    expect(isProviderConfigured("bedrock", { AWS_ACCESS_KEY_ID: "partial" })).toBe(false);
    expect(isProviderConfigured("bedrock", { AWS_REGION: "eu-central-1" })).toBe(true);
    expect(isProviderConfigured("bedrock", { AWS_PROFILE: "work" })).toBe(true);
    expect(providerSupportsMethod("bedrock", "api-key")).toBe(false);
    expect(providerSupportsMethod("bedrock", "aws-chain")).toBe(true);
  });
});
