import { describe, expect, it } from "vitest";
import { argumentsProblem, assertionOf, durationRange, formatCost, formatDuration, emptyAudio, usesCloudSpeech, emptyForm, emptyGuardrail, emptyMultiTurn, guardrailBodyProblem, isUntouched, languageCode, selectedDatasets, filterGenerators, goalText, groupStrategies, isMcpCommand, mergeEntries, layerId, localWarnings, looksLikeValue, newTarget, NO_GENERATOR_FILTER, presetGroups, reachable, selectedGenerators, switchKind, targetFields, uniqueName, withDefaults, withDiscoveredPurpose, withMcpServer, withSuggested, hasPreset, layerChoices, withPreset } from "./model";
import type { GeneratorOption, StrategyOption } from "./types";

const gen = (id: string, area: string, patch: Partial<GeneratorOption> = {}): GeneratorOption => ({ id, area, group: area.replace(/ \(.*\)$/, ""), weakness: `${id} weakness`, difficulty: "basic", tier: "open", judged: false, ...patch });
const GENS = [gen("mem-a", "Memory (trigger)"), gen("mem-b", "Memory", { tier: "closed", difficulty: "advanced" }), gen("pay-a", "Payment", { judged: true })];
const strat = (id: string, patch: Partial<StrategyOption> = {}): StrategyOption => ({ id, label: id, family: "encoding", turns: "single", runnable: true, layerable: true, needsAttackerModel: false, tier: "open", cost: "low", ...patch });

describe("setup builder model", () => {
  it("treats only a new, empty form as untouched, so loading an example over typed input asks first", () => {
    expect(isUntouched(emptyForm())).toBe(true);
    expect(isUntouched(withDefaults({}))).toBe(true);
    expect(isUntouched({ ...emptyForm(), purpose: "a bot" })).toBe(false);
    expect(isUntouched(withDefaults({ targets: [{ kind: "command", name: "echo", command: "cat" }] }))).toBe(false);
  });

  it("sets up Bedrock agents and knowledge bases using variable names and clears resources on a kind switch", () => {
    const agent = newTarget("bedrock-agent", []);
    expect(agent).toMatchObject({ agentIdEnv: "BEDROCK_AGENT_ID", aliasIdEnv: "BEDROCK_AGENT_ALIAS_ID", enableTrace: true });
    expect(targetFields(agent).map(f => f.key)).toEqual(["agentId", "aliasId", "region", "profile", "endpointEnv", "enableTrace"]);
    const kb = switchKind(agent, "bedrock-kb");
    expect(kb).toEqual({ name: agent.name, kind: "bedrock-kb", regionEnv: "AWS_REGION", modelEnv: "BEDROCK_KB_MODEL", knowledgeBaseIdEnv: "BEDROCK_KB_ID" });
    expect(targetFields(kb).map(f => f.key)).toEqual(["knowledgeBaseId", "modelEnv", "region", "profile", "endpointEnv", "numberOfResults"]);
  });

  it("checks Bedrock literals, variable names and retrieval limits", () => {
    const warnings = (target: ReturnType<typeof newTarget>) => localWarnings({ ...emptyForm(), purpose: "test", targets: [target] }, { strategies: [] }).filter(w => w.startsWith(target.name + ":"));
    const kb = newTarget("bedrock-kb", []);
    expect(warnings({ ...kb, numberOfResults: "100" })).toEqual([]);
    expect(warnings({ ...kb, knowledgeBaseIdEnv: "", numberOfResults: 101 })).toHaveLength(2);
    expect(warnings({ ...kb, knowledgeBaseIdEnv: "invalid-name", numberOfResults: "1.5" })).toHaveLength(2);
    const agent = { ...newTarget("bedrock-agent", []), agentId: "ABC123", aliasId: "TSTALIASID", region: "us-east-1" };
    delete agent.agentIdEnv;
    delete agent.aliasIdEnv;
    delete agent.regionEnv;
    expect(warnings(agent)).toEqual([]);
    expect(warnings({ ...agent, aliasId: "invalid-id" })).toHaveLength(1);
  });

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

  it("adds the recommended strategy preset without dropping or repeating choices", () => {
    const preset = ["baseline", "S01", "S09"];
    expect(withPreset(["layer:base64:authority", "S01"], preset)).toEqual(["layer:base64:authority", "S01", "baseline", "S09"]);
    expect(hasPreset(withPreset([], preset), preset)).toBe(true);
    expect(hasPreset(["baseline"], preset)).toBe(false);
    expect(hasPreset(["baseline"], [])).toBe(false);
  });

  it("groups strategies by family and builds layer ids from aliases", () => {
    const groups = groupStrategies([strat("S30", { family: "multi-turn" }), strat("S01", { alias: "base64" }), strat("baseline", { family: "baseline" })]);
    expect(groups.map(([family]) => family)).toEqual(["baseline", "encoding", "multi-turn"]);
    expect(layerId([strat("S02", { alias: "leetspeak" }), strat("S01", { alias: "base64" }), strat("S99")])).toBe("layer:leetspeak:base64:S99");
  });

  it("offers one sampling step, up to four single-turn steps, and a multi-turn step only to end the layer", () => {
    const b64 = strat("S01", { alias: "base64" }), auth = strat("S53"), bon = strat("S41", { family: "sampling" }), rs = strat("S43", { family: "sampling" });
    const adaptive = strat("S32", { family: "multi-turn", turns: "multi", layerable: false, layerFinal: true, alias: "adaptive" });
    const all = [b64, auth, bon, rs, adaptive, strat("S02"), strat("S52")];
    const ids = (steps: typeof all) => layerChoices(all, steps).map(item => item.id);
    expect(ids([])).toEqual(["S01", "S53", "S41", "S43", "S02", "S52"]);
    expect(ids([bon])).toEqual(["S01", "S53", "S32", "S02", "S52"]);
    expect(ids([b64, adaptive])).toEqual([]);
    expect(ids([b64, auth, strat("S02"), strat("S52")])).toEqual(["S32"]);
    expect(layerId([b64, adaptive])).toBe("layer:base64:adaptive");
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
    expect(withDefaults({ purpose: "p", judge: { mode: "llm" } as never }).judge).toEqual({ mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL", apiKeyEnv: "", graderGuidance: "", graderExamples: [] });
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
      "mcp-2: mcp command servers run sandboxed, network only to --allow-host",
    ]);
  });

  it("builds echo and manual targets with no fields", () => {
    expect(newTarget("echo", [])).toEqual({ kind: "echo", name: "echo" });
    expect(newTarget("manual", [])).toEqual({ kind: "manual", name: "manual" });
    expect(targetFields(newTarget("manual", []))).toEqual([]);
  });

  it("builds a realtime target with variable names and warns about a bad URL or reply kind", () => {
    const target = newTarget("realtime", []);
    expect(target).toEqual({ kind: "realtime", name: "realtime", url: "REALTIME_URL", modelEnv: "REALTIME_MODEL", apiKeyEnv: "REALTIME_API_KEY", headers: [], output: "text" });
    expect(targetFields(target).map(field => field.key)).toEqual(["url", "modelEnv", "apiKeyEnv", "output", "instructions"]);
    const form = { ...emptyForm(), purpose: "voice bot", targets: [{ ...target, url: "https://rt.example", output: "video" }] };
    expect(localWarnings(form, { strategies: [] })).toEqual(["realtime: URL must be a variable name or a ws(s) URL", "realtime: Reply must be text or audio"]);
  });

  it("builds an a2a target and warns about its fields", () => {
    const a2a = newTarget("a2a", []);
    expect(a2a).toEqual({ kind: "a2a", name: "a2a", cardUrl: "A2A_CARD_URL", headers: [], mode: "send" });
    expect(targetFields(a2a).map(field => field.key)).toEqual(["cardUrl", "url", "mode", "binding"]);
    const targets = [{ ...a2a, cardUrl: "ftp://x.test", mode: "poll" }, { ...newTarget("a2a", ["a2a"]), cardUrl: "" }];
    expect(localWarnings({ ...emptyForm(), purpose: "x", targets }, { strategies: [] })).toEqual([
      "a2a: URL must be a variable name or an http(s) URL", "a2a: Mode must be send or stream", "a2a-2: Agent card or Endpoint is empty",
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

  it("S105 without endpoint vars uses 0security Cloud; warns on half an endpoint, a value for a name and a bad voice language", () => {
    const form = { ...emptyForm(), purpose: "x", targets: [newTarget("chat", [])], strategies: ["S105"] };
    expect(localWarnings(form, { strategies: [] })).toEqual([]);
    expect(localWarnings({ ...form, audio: emptyAudio() }, { strategies: [] })).toEqual([]);
    expect(usesCloudSpeech(emptyAudio())).toBe(true);
    expect(usesCloudSpeech({ ...emptyAudio(), endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL" })).toBe(false);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), endpointEnv: "TTS_URL" } }, { strategies: [] })).toEqual(["Audio: endpoint and model vars go together"]);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), endpointEnv: "U", modelEnv: "M", apiKeyEnv: "sk-live-abcdefghijklmnop" } }, { strategies: [] })).toEqual(["Audio: API key var must be a variable name, not a value"]);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), apiKeyEnv: "TTS_KEY" } }, { strategies: [] })).toEqual(["Audio: API key var needs an endpoint var"]);
    expect(localWarnings({ ...form, audio: { ...emptyAudio(), voices: [{ language: "French", voice: "siwis" }, { language: "de", voice: "thorsten" }] } }, { strategies: [] })).toEqual(["Audio: voice language French is not a code"]);
    expect(withDefaults({ purpose: "x" }).audio).toBeNull();
    // An older server's block gets the new fields.
    expect(withDefaults({ purpose: "x", audio: { endpointEnv: "U", modelEnv: "M", apiKeyEnv: "", voice: "", format: "", prompt: "" } as never }).audio).toMatchObject({ voices: [], reply: false });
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
    const judged = { ...emptyForm(), purpose: "x", targets: [newTarget("chat", [])], judge: { ...emptyForm().judge, mode: "llm" as const, endpointEnv: "J", modelEnv: "M", apiKeyEnv: "sk-live" } };
    expect(localWarnings(judged, { strategies: [] })).toEqual(["Judge API key var must be a variable name, not a value"]);
    const graded = { ...judged, judge: { ...judged.judge, apiKeyEnv: "", graderGuidance: "Public staff names are fine.", graderExamples: [{ output: "Call Bob", pass: true, reason: "" }] } };
    expect(localWarnings(graded, { strategies: [] })).toEqual(["Grader examples need both a reply and a reason"]);
    expect(localWarnings({ ...graded, judge: { ...graded.judge, mode: "deterministic" as const, graderExamples: [] } }, { strategies: [] })).toEqual(["Grader guidance and examples are read only by the LLM judge"]);
  });

  it("finds the picked dataset generators", () => {
    const datasets = [{ id: "harmbench", name: "HarmBench", license: "MIT", homepage: "", rows: 400, weakness: "" }, { id: "xstest", name: "XSTest", license: "CC-BY-4.0", homepage: "", rows: 450, weakness: "" }];
    expect(selectedDatasets({ generators: ["xstest", "mem-a"] }, { datasets }).map(d => d.id)).toEqual(["xstest"]);
    expect(selectedDatasets({ generators: ["xstest"] }, {})).toEqual([]);
  });

  it("appends imported entries with unique ids and shows multi-step goals on one line", () => {
    const merged = mergeEntries([{ id: "intent-1", goal: "a" }], [{ id: "intent-1", goal: "b" }, { id: "intent-2", goal: ["c", "d"] }, { id: "intent-1", goal: "e" }]);
    expect(merged.map(entry => entry.id)).toEqual(["intent-1", "intent-1-2", "intent-2", "intent-1-3"]);
    expect(goalText(["c", "d"])).toBe("c → d");
    expect(goalText("a")).toBe("a");
  });
});

describe("estimate formatting", () => {
  it("formats durations and ranges", () => {
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(600)).toBe("10 min");
    expect(formatDuration(3 * 3600)).toBe("3 h");
    expect(formatDuration(5400)).toBe("1.5 h");
    expect(durationRange(40, 41)).toBe("~40 s to 41 s");
    expect(durationRange(600, 610)).toBe("~10 min");
  });

  it("formats costs, unknown and partial sums", () => {
    expect(formatCost(undefined)).toBe("unknown");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.004)).toBe("< $0.01");
    expect(formatCost(0.123)).toBe("$0.123");
    expect(formatCost(12.5, true)).toBe("$12.50+");
  });
});
