import { describe, expect, it } from "vitest";
import { ECHO_TARGET_COMMAND, EXAMPLE_NAMES, findExample, parseConfigText, planTests, REDTEAM_EXAMPLES } from "./index.js";

/** Uncomments the target lines (`  # - name:` and their `  #   key:` lines) so the real target of each example is checked too. */
const uncommentTargets = (yaml: string) => yaml.split("\n").map(line => (/^ {2}# (- | {2}\S)/.test(line) ? line.replace(/^ {2}# /, "  ") : line)).join("\n");

describe("redteam examples", () => {
  it("has the five named examples with unique names", () => {
    expect(EXAMPLE_NAMES).toEqual(["chat-bot", "rag", "mcp-agent", "http-target", "coding-agent"]);
    expect(new Set(EXAMPLE_NAMES).size).toBe(REDTEAM_EXAMPLES.length);
    expect(findExample("rag")?.title).toBe("RAG assistant");
    expect(findExample("nope")).toBeUndefined();
  });

  for (const example of REDTEAM_EXAMPLES) {
    it(`${example.name} validates, runs only the echo target, stays offline and plans reply tests`, () => {
      const config = parseConfigText(example.yaml);
      expect(config.targets).toEqual([expect.objectContaining({ name: "echo", kind: "command", command: ECHO_TARGET_COMMAND })]);
      expect(config.remote).toBe(false);
      expect(config.judge).toMatchObject({ mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL" });
      expect(config.purpose.length).toBeGreaterThan(20);
      expect(planTests(config).chatTests.length).toBeGreaterThan(0);
      // No secret, URL or host is ever written into the file: only names of environment variables.
      expect(example.yaml).not.toMatch(/https?:\/\/(?!host\/)[a-z]/i);
    });

    it(`${example.name}: the commented real target also validates`, () => {
      const config = parseConfigText(uncommentTargets(example.yaml));
      expect(config.targets.length).toBeGreaterThan(1);
    });
  }
});
