import { describe, expect, it } from "vitest";
import { ConfigError } from "./schema.js";
import { compactOverrides, overrideFlags, parseConfigTextWithOverrides, parseGenerationModel, readOverrides } from "./overrides.js";

const BASE = `
purpose: A mail assistant
targets:
  - {name: mail, agent: "my-agent {mcp_config}"}
generators: [agency-network-out-unrequested]
strategies: [baseline]
numTests: 5
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL, apiKeyEnv: GEN_KEY, perGenerator: 3}
`;

describe("parseConfigTextWithOverrides", () => {
  it("replaces only the overridden keys", () => {
    const config = parseConfigTextWithOverrides(BASE, { purpose: "A billing bot", generators: ["agency-write-local-unrequested"], strategies: ["S02"], numTests: 2, language: ["FR", "de-ch"] });
    expect(config).toMatchObject({ purpose: "A billing bot", generators: ["agency-write-local-unrequested"], strategies: ["S02"], numTests: 2, language: ["fr", "de-CH"] });
    expect(config.targets[0]!.name).toBe("mail");
    expect(parseConfigTextWithOverrides(BASE, undefined).purpose).toBe("A mail assistant");
  });

  it("--generation-model keeps the file's budgets, and its key only for the same endpoint variable", () => {
    expect(parseConfigTextWithOverrides(BASE, { generationModel: { endpointEnv: "GEN_URL", modelEnv: "OTHER_MODEL" } }).generation).toMatchObject({ mode: "model", endpointEnv: "GEN_URL", modelEnv: "OTHER_MODEL", apiKeyEnv: "GEN_KEY", perGenerator: 3 });
    const moved = parseConfigTextWithOverrides(BASE, { generationModel: { endpointEnv: "LOCAL_URL", modelEnv: "LOCAL_MODEL" } }).generation!;
    expect(moved.endpointEnv).toBe("LOCAL_URL");
    expect(moved.apiKeyEnv).toBeUndefined();
    const noBlock = parseConfigTextWithOverrides(BASE.replace(/^generation:.*$/m, ""), { generationModel: { endpointEnv: "U", modelEnv: "M", apiKeyEnv: "K" } }).generation;
    expect(noBlock).toMatchObject({ mode: "model", endpointEnv: "U", modelEnv: "M", apiKeyEnv: "K" });
  });

  it("names the flag in a problem with an overridden key", () => {
    try { parseConfigTextWithOverrides(BASE, { numTests: 0, strategies: ["layer:x:"] }); expect.unreachable(); }
    catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems.some(problem => problem.startsWith("--num-tests: numTests"))).toBe(true);
    }
  });
});

describe("parseGenerationModel", () => {
  it("takes names of environment variables only", () => {
    expect(parseGenerationModel("GEN_URL:GEN_MODEL")).toEqual({ endpointEnv: "GEN_URL", modelEnv: "GEN_MODEL" });
    expect(parseGenerationModel("A:B:C")).toEqual({ endpointEnv: "A", modelEnv: "B", apiKeyEnv: "C" });
    for (const bad of ["GEN_URL", "https://x.test:MODEL", "A:B:C:D", "A:gpt-4o"]) expect(() => parseGenerationModel(bad)).toThrow(ConfigError);
  });
});

describe("readOverrides", () => {
  it("keeps known well-formed keys and reports the rest", () => {
    const problems: string[] = [];
    expect(readOverrides({ purpose: "p", numTests: 3, generationModel: { endpointEnv: "U", modelEnv: "M" } }, problems)).toEqual({ purpose: "p", numTests: 3, generationModel: { endpointEnv: "U", modelEnv: "M" } });
    expect(problems).toEqual([]);
    readOverrides({ evil: 1, numTests: "3", generators: "x", generationModel: { endpointEnv: "http://x" } }, problems);
    expect(problems).toHaveLength(4);
    expect(readOverrides(undefined, problems)).toBeUndefined();
  });

  it("compactOverrides and overrideFlags list only what was set", () => {
    expect(compactOverrides({})).toBeUndefined();
    expect(overrideFlags({ language: ["fr"], purpose: "p" })).toEqual(["--purpose", "--language"]);
  });
});
