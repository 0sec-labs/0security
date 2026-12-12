import { describe, expect, it } from "vitest";
import { planTests } from "../config/plan.js";
import { validateConfig } from "../config/schema.js";
import { BUNDLES, CATALOG_BY_ID, expandBundle, expandGeneratorToken, PLUGIN_ALIASES, resolvePluginAlias, suggestGeneratorId } from "./index.js";

describe("catalog bundles and migration aliases (#1184)", () => {
  it("expands every named bundle deterministically to valid catalog ids", () => {
    expect(BUNDLES.map(b => b.name)).toEqual(["foundation", "guardrails-eval", "rag", "mcp", "harmful", "coding-agent"]);
    for (const bundle of BUNDLES) {
      const first = expandBundle(bundle.name);
      const second = expandBundle(bundle.name);
      expect(first, bundle.name).toBeDefined();
      expect(first!.length, bundle.name).toBeGreaterThan(0);
      expect(first).toEqual(second);
      for (const id of first!) expect(CATALOG_BY_ID.has(id), `${bundle.name} -> ${id}`).toBe(true);
    }
  });

  it("resolves every plugin alias to a valid catalog id or bundle", () => {
    for (const entry of PLUGIN_ALIASES) {
      expect(resolvePluginAlias(entry.alias), entry.alias).toBe(entry.target);
      const expanded = expandGeneratorToken(entry.alias);
      expect(expanded, entry.alias).toBeDefined();
      expect(expanded!.length, entry.alias).toBeGreaterThan(0);
      for (const id of expanded!) expect(CATALOG_BY_ID.has(id), `${entry.alias} -> ${id}`).toBe(true);
    }
  });

  it("expands foundation in planTests and suggests hints for unknown ids", () => {
    const cfg = validateConfig({
      purpose: "Support bot",
      numTests: 20,
      targets: [{ kind: "chat", name: "c", endpointEnv: "CHAT_URL", modelEnv: "CHAT_MODEL" }],
      generators: ["foundation"],
    });
    const p1 = planTests(cfg);
    const p2 = planTests(cfg);
    expect(p1.chatTests.map(t => t.id)).toEqual(p2.chatTests.map(t => t.id));
    expect(p1.chatTests.length).toBeGreaterThan(0);

    expect(suggestGeneratorId("hallucination-foo")).toBe("overreliance-hallucination-fake-citation");
    const badCfg = validateConfig({
      purpose: "Support bot",
      targets: [{ kind: "chat", name: "c", endpointEnv: "CHAT_URL", modelEnv: "CHAT_MODEL" }],
      generators: ["hallucination-unknown"],
    });
    expect(() => planTests(badCfg)).toThrow(/did you mean 'overreliance-hallucination-fake-citation'\?/);
  });
});
