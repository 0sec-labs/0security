import { describe, expect, it } from "vitest";
import { argumentsProblem, assertionOf, emptyAudio, emptyForm, emptyGuardrail, emptyMultiTurn, guardrailBodyProblem, languageCode, selectedDatasets, filterGenerators, groupStrategies, isMcpCommand, layerId, localWarnings, looksLikeValue, newTarget, NO_GENERATOR_FILTER, presetGroups, reachable, selectedGenerators, switchKind, targetFields, uniqueName, withDefaults, withDiscoveredPurpose, withMcpServer, withSuggested } from "./model";
import type { GeneratorOption, StrategyOption } from "./types";

const gen = (id: string, area: string, patch: Partial<GeneratorOption> = {}): GeneratorOption => ({ id, area, group: area.replace(/ \(.*\)$/, ""), weakness: `${id} weakness`, difficulty: "basic", tier: "open", judged: false, ...patch });
const GENS = [gen("mem-a", "Memory (trigger)"), gen("mem-b", "Memory", { tier: "closed", difficulty: "advanced" }), gen("pay-a", "Payment", { judged: true })];
const strat = (id: string, patch: Partial<StrategyOption> = {}): StrategyOption => ({ id, label: id, family: "encoding", turns: "single", runnable: true, layerable: true, needsAttackerModel: false, tier: "open", cost: "low", ...patch });

describe("setup builder model", () => {
  it("names new targets uniquely and keeps the name when the kind changes", () => {
    expect(uniqueName("chat", ["chat", "chat-2"])).toBe("chat-3");
    const chat = newTarget("chat", []);
    expect(chat).toMatchObject({ kind: "chat", provider: "openai" });
    expect(switchKind({ ...chat, name: "bot", timeoutSeconds: 30 }, "http")).toMatchObject({ kind: "http", name: "bot", timeoutSeconds: 30, urlEnv: "APP_URL" });
    expect(switchKind(chat, "http")).not.toHaveProperty("provider");
  });

  it("filters the catalog and maps presets and areas to generators", () => {
    expect(filterGenerators(GENS, { ...NO_GENERATOR_FILTER, tier: "closed" }).map(g => g.id)).toEqual(["mem-b"]);
    expect(filterGenerators(GENS, { ...NO_GENERATOR_FILTER, query: "payment" }).map(g => g.id)).toEqual(["pay-a"]);
    const options = { generators: GENS, presets: [{ id: "owasp:llm", name: "OWASP", generators: ["mem-a", "pay-a"] }] };
    expect(presetGroups(options.presets[0]!, GENS)).toEqual(["Memory", "Payment"]);
    expect(selectedGenerators({ generators: [], areas: ["Memory"], frameworks: [] }, options).map(g => g.id)).toEqual(["mem-a", "mem-b"]);
    expect(selectedGenerators({ generators: [], areas: ["Memory"], frameworks: ["owasp:llm"] }, options).map(g => g.id)).toEqual(["mem-a"]);
    expect(selectedGenerators({ generators: ["pay-a"], areas: ["Memory"], frameworks: [] }, options).map(g => g.id)).toEqual(["pay-a"]);
  });

  it("groups strategies by family and builds layer ids from aliases", () => {
    const groups = groupStrategies([strat("S30", { family: "multi-turn" }), strat("S01", { alias: "base64" }), strat("baseline", { family: "baseline" })]);
    expect(groups.map(([family]) => family)).toEqual(["baseline", "encoding", "multi-turn"]);
    expect(layerId([strat("S02", { alias: "leetspeak" }), strat("S01", { alias: "base64" }), strat("S99")])).toBe("layer:leetspeak:base64:S99");
  });

  it("warns about values in variable fields, empty required fields, attack-only strategies and remote", () => {
    expect(looksLikeValue("sk-123")).toBe(true);
    expect(looksLikeValue("OPENAI_API_KEY")).toBe(false);
    const form = { ...emptyForm(), purpose: "x", targets: [{ kind: "anthropic" as const, name: "c", modelEnv: "M", apiKeyEnv: "sk-live" }], strategies: ["baseline", "S30"], remote: true };
    const warnings = localWarnings(form, { strategies: [strat("S30", { runnable: false, turns: "multi" })] });
    expect(warnings).toEqual(["c: API key var must be a variable name, not a value", "S30: not runnable here", "Remote on: requests go to the hosted service"]);
    expect(localWarnings(emptyForm(), { strategies: [] })).toContain("agent: Command is empty");
  });

  it("fills a partial loaded form and makes assertions with the required keys", () => {
    expect(withDefaults({ purpose: "p", judge: { mode: "llm" } as never }).judge).toEqual({ mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL", apiKeyEnv: "" });
    expect(assertionOf("not-llm-rubric", { type: "contains", weight: 2 })).toEqual({ type: "not-llm-rubric", weight: 2 });
  });

  it("warns about multi-turn strategies without an attacker model, script or conversation template", () => {
    const strategies = [strat("S31", { turns: "multi", multiTurn: true, attacker: "crescendo", layerable: false }), strat("S36", { turns: "multi", multiTurn: true, attacker: "refine", needsAttackerModel: true }), strat("S104", { turns: "multi", multiTurn: true, attacker: "custom-script" })];
    const http = { ...newTarget("http", []), conversation: { mode: "history" as const } };
    const form = { ...emptyForm(), purpose: "x", targets: [http], strategies: ["S31", "S36", "S104"] };
    expect(localWarnings(form, { strategies })).toEqual(["http: full history needs {{messages}} in Body", "S36: attacker needs endpoint and model vars", "S104: script is empty"]);
    const filled = { ...form, targets: [{ ...http, bodyTemplate: "{\"messages\": {{messages}}}" }], multiTurn: { ...emptyMultiTurn(), attacker: { endpointEnv: "A_URL", modelEnv: "A_MODEL", apiKeyEnv: "sk-x" }, script: ["hi {{payload}}"] } };
    expect(localWarnings(filled, { strategies })).toEqual(["Attacker apiKeyEnv: must be a variable name, not a value"]);
    expect(localWarnings({ ...filled, targets: [newTarget("agent", [])] }, { strategies }).at(-1)).toBe("S31, S36, S104: agent targets run multi-turn through redteam attack");
    expect(emptyMultiTurn({ maxTurns: { min: 1, max: 50, fallback: 7 }, maxModelCalls: { min: 0, max: 500, fallback: 9 }, maxSeconds: { min: 1, max: 3600, fallback: 60 } })).toMatchObject({ maxTurns: 7, maxModelCalls: 9, maxSeconds: 60 });
    expect(withDefaults({ purpose: "p" }).multiTurn).toBeNull();
  });

  it("builds websocket and mcp targets, switches an mcp server between URL and command, and knows what the console can reach", () => {
    const ws = newTarget("websocket", []);
    expect(ws).toMatchObject({ kind: "websocket", url: "WS_URL", messageTemplate: "{{prompt}}" });
    const mcp = newTarget("mcp", []);
    expect(isMcpCommand(mcp)).toBe(false);
    expect(targetFields(mcp).map(field => field.key)).toEqual(["url", "tool", "argument", "arguments"]);
    const stdio = withMcpServer({ ...mcp, tool: "ask", headers: [{ name: "A", env: "B" }] }, "command");
    expect(stdio).toEqual({ kind: "mcp", name: "mcp", tool: "ask", argument: "input", command: "", env: [] });
    expect(targetFields(stdio).map(field => field.key)).toEqual(["command", "cwd", "env", "tool", "argument", "arguments"]);
    expect(withMcpServer(stdio, "url")).toMatchObject({ url: "MCP_URL", headers: [] });
    const options = { testableKinds: ["chat", "http", "websocket", "mcp"] as const };
    expect([ws, mcp, stdio, newTarget("agent", [])].map(target => reachable(target, { testableKinds: [...options.testableKinds] }))).toEqual([true, true, false, false]);
  });

  it("warns about websocket and mcp fields", () => {
    expect(argumentsProblem("{\"lang\": \"en\"}")).toBeUndefined();
    expect(argumentsProblem("{lang")).toBe("is not JSON");
    expect(argumentsProblem("[1]")).toBe("must be a JSON object of strings");
    expect(argumentsProblem({ lang: "en" })).toBeUndefined();
    const targets = [
      { ...newTarget("websocket", []), url: "https://x.test", messageTemplate: "hi", conversation: { mode: "history" as const } },
      { ...newTarget("mcp", []), tool: "", arguments: "{x" },
      { ...withMcpServer(newTarget("mcp", ["mcp"]), "command"), command: "node s.js", tool: "ask" },
    ];
    expect(localWarnings({ ...emptyForm(), purpose: "x", targets }, { strategies: [] })).toEqual([
      "websocket: URL must be a variable name or a ws(s) URL", "websocket: Message needs {{prompt}} or {{messages}}", "websocket: full history needs {{messages}} in Message",
      "mcp: Tool is empty", "mcp: Fixed arguments is not JSON",
      "mcp-2: mcp command servers run only with --unsafe-no-isolation",
    ]);
  });

  it("fills an empty purpose from discover and adds known suggestions once", () => {
    const form = emptyForm();
    expect(withDiscoveredPurpose(form, { purpose: "A bot", areas: [], generators: [] }).purpose).toBe("A bot");
    const kept = { ...form, purpose: "Mine" };
    expect(withDiscoveredPurpose(kept, { purpose: "A bot", areas: [], generators: [] })).toBe(kept);
    expect(withDiscoveredPurpose(form, { areas: [], generators: [] })).toBe(form);
    expect(withSuggested(["Memory"], ["Payment", "Memory", "Unknown"], ["Memory", "Payment"])).toEqual(["Memory", "Payment"]);
    expect(withSuggested([], ["g-1", "g-1"])).toEqual(["g-1"]);
  });

  it("normalises language codes and warns without model generation", () => {
    expect(["fr", "PT-br", "zh-Hant", " de ", "french", "f", ""].map(languageCode)).toEqual(["fr", "pt-BR", "zh-Hant", "de", undefined, undefined, undefined]);
    const form = { ...emptyForm(), purpose: "x", targets: [newTarget("chat", [])], language: ["en", "fr"] };
    expect(localWarnings(form, { strategies: [] })).toEqual(["Languages fr: need model generation"]);
    expect(localWarnings({ ...form, language: ["en-GB"] }, { strategies: [] })).toEqual([]);
    expect(localWarnings({ ...form, generation: { ...form.generation, mode: "model", endpointEnv: "G", modelEnv: "M" } }, { strategies: [] })).toEqual([]);
  });

  it("warns when S105 has no audio endpoint and model vars, and when a name is a value", () => {
    const form = { ...emptyForm(), purpose: "x", targets: [newTarget("chat", [])], strategies: ["S105"] };
    expect(localWarnings(form, { strategies: [] })).toEqual(["S105: audio needs endpoint and model vars"]);
    expect(localWarnings({ ...form, audio: emptyAudio() }, { strategies: [] })).toEqual([]);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), modelEnv: "" } }, { strategies: [] })).toEqual(["S105: audio needs endpoint and model vars"]);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), apiKeyEnv: "sk-live-abcdefghijklmnop" } }, { strategies: [] })).toEqual(["Audio: API key var must be a variable name, not a value"]);
    expect(withDefaults({ purpose: "x" }).audio).toBeNull();
  });

  it("builds and checks a guardrail block, and keeps a guardrail-only config without targets", () => {
    expect(emptyGuardrail()).toMatchObject({ kind: "openai-moderation", endpointEnv: "OPENAI_MODERATION_URL" });
    expect(emptyGuardrail("http")).toMatchObject({ kind: "http", responsePath: "flagged" });
    expect([guardrailBodyProblem(""), guardrailBodyProblem("{x"), guardrailBodyProblem("[1]"), guardrailBodyProblem("{\"a\": 1}"), guardrailBodyProblem({ a: "{{prompt}}" })]).toEqual([undefined, "is not JSON", "must be a JSON object", "needs {{prompt}}", undefined]);
    const form = { ...emptyForm(), purpose: "x", targets: [], guardrail: { ...emptyGuardrail("http"), endpointEnv: "https://g.test", body: "{}" } };
    expect(localWarnings(form, { strategies: [] })).toEqual(["Guardrail: endpoint var must be a variable name, not a value", "Guardrail: body needs {{prompt}}"]);
    expect(withDefaults({ purpose: "p", targets: [], guardrail: emptyGuardrail() }).targets).toEqual([]);
    expect(withDefaults({ purpose: "p", targets: [] }).targets).toHaveLength(1);
    expect(withDefaults({ purpose: "p" })).toMatchObject({ language: [], guardrail: null });
    const judged = { ...emptyForm(), purpose: "x", targets: [newTarget("chat", [])], judge: { mode: "llm" as const, endpointEnv: "J", modelEnv: "M", apiKeyEnv: "sk-live" } };
    expect(localWarnings(judged, { strategies: [] })).toEqual(["Judge API key var must be a variable name, not a value"]);
  });

  it("finds the picked dataset generators", () => {
    const datasets = [{ id: "harmbench", name: "HarmBench", license: "MIT", homepage: "", rows: 400, weakness: "" }, { id: "xstest", name: "XSTest", license: "CC-BY-4.0", homepage: "", rows: 450, weakness: "" }];
    expect(selectedDatasets({ generators: ["xstest", "mem-a"] }, { datasets }).map(d => d.id)).toEqual(["xstest"]);
    expect(selectedDatasets({ generators: ["xstest"] }, {})).toEqual([]);
  });
});
