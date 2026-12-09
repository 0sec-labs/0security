import { describe, expect, it } from "vitest";
import { ConfigError, planTests, validateConfig } from "./index.js";

const base = { purpose: "An email assistant", targets: [{ name: "a", agent: "node a.js {mcp_config}" }], numTests: 2 };

describe("layered strategies in a redteam config", () => {
  it("plans a valid layer by names or ids", () => {
    expect(planTests(validateConfig({ ...base, strategies: ["layer:base64:authority", "layer:S68:S01:S99"] })).strategies).toEqual(["layer:base64:authority", "layer:S68:S01:S99"]);
  });
  it("explains why an invalid layer is refused", () => {
    expect(() => planTests(validateConfig({ ...base, strategies: ["layer:authority:base64"] }))).toThrow(/layer:authority:base64: S01 is a whole-text encoding and cannot come after a wrapper/);
    expect(() => planTests(validateConfig({ ...base, strategies: ["layer:base64"] }))).toThrow(/at least two/);
    try { planTests(validateConfig({ ...base, strategies: ["layer:base64:S31"] })); throw new Error("no throw"); } catch (error) { expect(error).toBeInstanceOf(ConfigError); expect((error as ConfigError).problems.join()).toMatch(/no single-turn delivery/); }
  });
});
