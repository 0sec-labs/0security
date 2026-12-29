import { describe, expect, it } from "vitest";
import { scanAgentMarkdown } from "./frontmatter.js";
import { scanSettings } from "./settings.js";

describe("Kiro agent permissions.rules", () => {
  it("flags broad shell permissions in .kiro/agents/*.md front matter", () => {
    const md = `---\ntools: ["*"]\npermissions:\n  rules:\n    - capability: shell\n      match: ["*"]\n      effect: allow\n---\n`;
    const findings = scanAgentMarkdown(".kiro/agents/dev.md", md, ".kiro/agents/dev.md");
    expect(findings.map(({ ruleId, line }) => [ruleId, line])).toEqual([["agent-config/broad-permission", 6]]);
  });

  it("flags broad shell permissions in nested .kiro/agents/*/*.json", () => {
    const json = JSON.stringify({
      permissions: { rules: [{ capability: "shell", match: ["*"], effect: "allow" }] },
    });
    const findings = scanSettings(".kiro/agents/team/dev.json", json, JSON.parse(json));
    expect(findings.some((f) => f.ruleId === "agent-config/broad-permission")).toBe(true);
  });
});
