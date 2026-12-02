import { describe, expect, it } from "vitest";
import { resolveTriageModel, triageProviderNotice } from "./triage-model.js";

describe("resolveTriageModel", () => {
  it("prefers the CLI flag over the environment and the setting", () => {
    expect(resolveTriageModel({
      flag: "from-cli",
      setting: "from-setting",
      env: { ZERO_TRIAGE_MODEL: "from-env" },
    })).toEqual({ kind: "chosen", model: "from-cli", source: "cli" });
  });

  it("prefers ZERO_TRIAGE_MODEL over the setting when the flag is absent", () => {
    expect(resolveTriageModel({
      setting: "from-setting",
      env: { ZERO_TRIAGE_MODEL: "from-env" },
    })).toEqual({ kind: "chosen", model: "from-env", source: "env" });
  });

  it("uses the setting when flag and env are unset", () => {
    expect(resolveTriageModel({ setting: " from-setting ", env: {} }))
      .toEqual({ kind: "chosen", model: "from-setting", source: "setting" });
  });

  it("treats a bare --triage (true) as no CLI model so env or setting can win", () => {
    expect(resolveTriageModel({ flag: true, setting: "from-setting", env: {} }))
      .toEqual({ kind: "chosen", model: "from-setting", source: "setting" });
    expect(resolveTriageModel({ flag: true, env: { ZERO_TRIAGE_MODEL: "from-env" }, setting: "from-setting" }))
      .toEqual({ kind: "chosen", model: "from-env", source: "env" });
  });

  it("is unset when nothing names a model", () => {
    expect(resolveTriageModel({ flag: true, setting: "  ", env: {} })).toEqual({ kind: "unset" });
    expect(resolveTriageModel({ env: {} })).toEqual({ kind: "unset" });
  });
});

describe("triageProviderNotice", () => {
  const env = { Z_AI_API_KEY: "x", OPENAI_API_KEY: "x" };
  it("names the cheap pass provider when it differs from the main model's", () => {
    const line = triageProviderNotice({ smallModel: "glm-5.2", mainModel: "gpt-5.5", env, receives: "the code" });
    expect(line).toContain("z-ai");
    expect(line).toContain("glm-5.2");
  });
  it("is silent for the same provider, and when a provider is pinned", () => {
    expect(triageProviderNotice({ smallModel: "gpt-5.4-mini", mainModel: "gpt-5.5", env, receives: "x" })).toBeUndefined();
    expect(triageProviderNotice({ smallModel: "glm-5.2", mainModel: "gpt-5.5", provider: "openai", env, receives: "x" })).toBeUndefined();
  });
  it("does not name a provider whose credentials are not configured", () => {
    expect(triageProviderNotice({ smallModel: "glm-5.2", mainModel: "gpt-5.5", env: { OPENAI_API_KEY: "x" }, receives: "x" })).toBeUndefined();
  });
});
