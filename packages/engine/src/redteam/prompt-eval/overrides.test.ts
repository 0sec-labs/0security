import { describe, expect, it } from "vitest";
import { ConfigError } from "../config/schema.js";
import { applyVarOverrides, parseConfigTextWithEvalOverrides, parseVarFlags, promptsFromFile, targetsFromText } from "./overrides.js";

const config = `
purpose: A support bot
targets:
  - {name: a, kind: chat, endpointEnv: E, modelEnv: M}
evals:
  prompts:
    - {id: p1, template: "Answer {{q}}"}
  cases:
    - {id: c1, vars: {q: hi}, assert: [{type: contains, value: ok}]}
    - {id: c2, vars: {q: yo}, assert: [{type: contains, value: ok}]}
`;
const problems = (fn: () => unknown): string => { try { fn(); return ""; } catch (error) { return (error as ConfigError).problems.join("\n"); } };

describe("evals overrides", () => {
  it("--var sets a value on every case, over the case's own", () => {
    const c = parseConfigTextWithEvalOverrides(config, { vars: { q: "forced", extra: "x" } });
    expect(c.evals!.cases.map(x => x.vars)).toEqual([{ q: "forced", extra: "x" }, { q: "forced", extra: "x" }]);
    expect(applyVarOverrides(c.evals!, { q: "again" }).cases[0]!.vars["q"]).toBe("again");
  });

  it("--prompt replaces the prompts, and the prefix and suffix wrap every template", () => {
    const c = parseConfigTextWithEvalOverrides(config, { prompts: promptsFromFile("dir/my prompt.txt", "One {{q}}\n---\nTwo {{q}}\n"), promptPrefix: "[sys] ", promptSuffix: " [end]" });
    expect(c.evals!.prompts).toEqual([{ id: "my-prompt:1", template: "[sys] One {{q}} [end]" }, { id: "my-prompt:2", template: "[sys] Two {{q}} [end]" }]);
    // A prompt placeholder no case defines is still caught, and blamed on the flag.
    expect(problems(() => parseConfigTextWithEvalOverrides(config, { prompts: [{ id: "p", template: "{{missing}}" }] }))).toMatch(/does not define/);
    expect(problems(() => parseConfigTextWithEvalOverrides(config, { promptPrefix: "\u0001" }))).toMatch(/^--prompt-prefix: evals\.prompts\[0\]\.template: contains a control character/);
  });

  it("--target-config replaces the targets and is checked like the file", () => {
    const targets = targetsFromText("targets:\n  - {name: b, kind: chat, endpointEnv: B_URL, modelEnv: B_MODEL}\n");
    expect(parseConfigTextWithEvalOverrides(config, { targets }).targets.map(t => t.name)).toEqual(["b"]);
    expect(targetsFromText("[{name: c, kind: chat, endpointEnv: E, modelEnv: M}]")).toHaveLength(1);
    expect(problems(() => parseConfigTextWithEvalOverrides(config, { targets: [{ name: "x", kind: "chat", endpointEnv: "https://evil" }] }))).toMatch(/^--target-config: targets\[0\]/m);
    expect(() => targetsFromText("{}")).toThrow(ConfigError);
  });

  it("--tests replaces the cases with one dataset case, and prompts can come from flags alone", () => {
    const bare = "purpose: x\ntargets:\n  - {name: a, kind: chat, endpointEnv: E, modelEnv: M}\n";
    const c = parseConfigTextWithEvalOverrides(bare, { tests: "rows.csv", prompts: [{ id: "p", template: "{{q}}" }] });
    expect(c.evals!.cases).toEqual([{ id: "tests", vars: {}, assert: [], dataset: "rows.csv" }]);
    expect(parseConfigTextWithEvalOverrides(bare, { createEvals: true }).evals).toMatchObject({ prompts: [], cases: [] });
    expect(parseConfigTextWithEvalOverrides(bare, undefined).evals).toBeUndefined();
  });

  it("reads --var flags strictly", () => {
    expect(parseVarFlags(["a=1", "b=x=y", "a=2"])).toEqual({ a: "2", b: "x=y" });
    expect(() => parseVarFlags(["novalue"])).toThrow(/name=value/);
    expect(() => parseVarFlags(["1a=x"])).toThrow(/name=value/);
    expect(() => parseVarFlags(["a=\u0007"])).toThrow(/control/);
  });

  it("names a prompt file's prompt after the file", () => {
    expect(promptsFromFile("/x/../--weird.prompt.md", "hello\n")).toEqual([{ id: "weird.prompt", template: "hello" }]);
    expect(promptsFromFile("!!!.txt", "a")).toEqual([{ id: "prompt", template: "a" }]);
  });
});
