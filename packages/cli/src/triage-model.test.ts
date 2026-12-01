import { describe, expect, it } from "vitest";
import { resolveTriageModel } from "./triage-model.js";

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
