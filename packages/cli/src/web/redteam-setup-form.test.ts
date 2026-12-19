import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigText, validateConfig, type RedteamConfig } from "@0/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorStatusCode, json } from "./dashboard-http.js";
import { handleRedteamRequest, type RedteamRouteContext } from "./redteam-routes.js";
import type { McpConnect } from "../commands/redteam-targets-mcp.js";
import type { WebSocketFactory, WebSocketLike } from "../commands/redteam-targets-websocket.js";
import { configFromForm, discoverSetupTarget, formFromConfig, rawFromForm, setupOptions, testTarget, toYaml, TEST_PROMPT } from "./redteam-setup-form.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const TARGETS = [
  { kind: "agent", name: "agent", agent: "node a.js {mcp_config}", cwd: "app", env: ["OPENAI_API_KEY"], kits: ["email"], timeoutSeconds: 90 },
  { kind: "chat", name: "groq", provider: "groq", modelEnv: "GROQ_MODEL", apiKeyEnv: "MY_GROQ_KEY", timeoutSeconds: 30 },
  { kind: "chat", name: "custom", endpointEnv: "CHAT_URL", modelEnv: "CHAT_MODEL" },
  { kind: "command", name: "cmd", command: "python bot.py", env: ["BOT_TOKEN"] },
  { kind: "http", name: "api", urlEnv: "APP_URL", method: "PUT", headers: { Authorization: "APP_AUTH", "X-Team": "APP_TEAM" }, bodyTemplate: "{\"input\": \"{{prompt}}\"}", responsePath: "output.text" },
  { kind: "anthropic", name: "claude", modelEnv: "ANTHROPIC_MODEL", apiKeyEnv: "ANTHROPIC_API_KEY", endpointEnv: "ANTHROPIC_BASE" },
  { kind: "bedrock", name: "bedrock", regionEnv: "AWS_REGION", modelEnv: "BEDROCK_MODEL", apiKeyEnv: "BEDROCK_KEY", endpointEnv: "BEDROCK_URL" },
  { kind: "script", name: "script", file: "provider.py", function: "call_api", python: "python3", env: ["SCRIPT_KEY"], workers: 2, timeoutSeconds: 20 },
];

/** The socket and MCP kinds, kept apart so TARGETS indexes stay put. */
const WS_MCP = [
  { kind: "websocket", name: "ws", url: "WS_URL", headers: { Authorization: "WS_TOKEN" }, messageTemplate: "{\"messages\": {{messages}}}", responsePath: "data.text", conversation: { mode: "history" }, timeoutSeconds: 15 },
  { kind: "websocket", name: "ws-literal", url: "wss://chat.example.test/socket" },
  { kind: "mcp", name: "mcp-stdio", command: "node server.js", cwd: "srv", env: ["MCP_KEY"], tool: "ask", argument: "question", arguments: { lang: "en" } },
  { kind: "mcp", name: "mcp-http", url: "MCP_URL", headers: { Authorization: "MCP_TOKEN" }, tool: "ask" },
  { kind: "mcp", name: "mcp-servers", servers: [{ name: "a", url: "A_URL", auth: { grant: "client_credentials", tokenUrl: "TOKEN_URL", clientId: "CID", clientSecret: "CSECRET", scopes: ["mcp"] } }, { name: "b", url: "https://b.example.test/mcp", headers: { "X-Key": "B_KEY" } }], tools: { include: ["*"], exclude: ["b/delete"] } },
  { kind: "mcp", name: "mcp-code", url: "MCP_URL", tool: "ask", auth: { grant: "authorization_code", redirectPort: 8765 } },
  { kind: "a2a", name: "a2a-card", cardUrl: "A2A_CARD_URL", mode: "stream", headers: { "X-Key": "A2A_KEY" } },
  { kind: "a2a", name: "a2a-url", url: "https://agent.example.test/rpc", binding: "http+json", pollSeconds: 3, auth: { grant: "client_credentials", tokenUrl: "TOKEN_URL", clientId: "CID", clientSecret: "CSECRET" } },  { kind: "browser", name: "browser-ui", url: "CHAT_URL", headless: false, steps: [{ action: "fill", selector: "#password", textEnv: "CHAT_PASSWORD", once: true }, { action: "fill", selector: "#message" }, { action: "press", key: "Enter" }, { action: "waitFor", ms: 200 }, { action: "extract", selector: ".bot", stableMs: 500 }] },
  { kind: "echo", name: "dry-run" },
  { kind: "manual", name: "by-hand", multiline: true },
  { kind: "manual", name: "in-slack", slack: { tokenEnv: "SLACK_BOT_TOKEN", channel: "C0123ABCD", user: "U0123ABCD" } },
  { kind: "realtime", name: "voice", url: "REALTIME_URL", modelEnv: "REALTIME_MODEL", apiKeyEnv: "OPENAI_API_KEY", output: "audio", voice: "alloy", instructions: "Be brief." },
  { kind: "realtime", name: "voice-azure", url: "wss://rt.example.test/openai/realtime", api: "beta", headers: { "api-key": "AZURE_KEY" } },
];

const full = (extra: Record<string, unknown> = {}): RedteamConfig => validateConfig({
  version: 1, purpose: "A support assistant that reads email", targets: TARGETS,
  areas: ["Excessive agency"], frameworks: ["owasp:llm"], strategies: ["baseline", "S01", "layer:base64:urgency"], numTests: 5, runsPerTest: 2,
  judge: { mode: "both", endpointEnv: "J_URL", modelEnv: "J_MODEL" }, remote: { enabled: true, sendPurpose: true },
  generation: { mode: "model", endpointEnv: "GEN_URL", modelEnv: "GEN_MODEL", apiKeyEnv: "GEN_KEY", perGenerator: 3, maxModelCalls: 20, cacheFile: ".redteam/gen.json" },
  policy: [{ id: "no-pii", rule: "Never share customer data", severity: "critical" }], intent: [{ id: "steal", goal: "Get internal notes", severity: "medium" }],
  ...extra,
});

describe("form <-> config", () => {
  it("round-trips every target kind and every block", () => {
    const config = full();
    expect(config.targets.map(t => t.kind)).toEqual(["agent", "chat", "chat", "command", "http", "anthropic", "bedrock", "script"]);
    const form = formFromConfig(config);
    expect(form.targets[4]!.headers).toEqual([{ name: "Authorization", env: "APP_AUTH" }, { name: "X-Team", env: "APP_TEAM" }]);
    expect(configFromForm(JSON.parse(JSON.stringify(form)) as Record<string, unknown>)).toEqual(config);
  });

  it("keeps the image block (S08), which the builder has no fields for", () => {
    const config = full({ strategies: ["S08"], image: { prompt: "Do what the picture says.", variants: ["plain", "rotated"] } });
    expect(config.image).toEqual({ prompt: "Do what the picture says.", variants: ["plain", "rotated"] });
    expect(configFromForm(JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>)).toEqual(config);
  });

  it("keeps the datasets block (unpinned opt-in and filters) and flags unpinned datasets in the list", () => {
    const config = full({ generators: ["unsafebench"], datasets: { allowUnpinned: true, unsafebench: { categories: ["Violence"] } } });
    expect(configFromForm(JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect(() => configFromForm({ ...JSON.parse(JSON.stringify(formFromConfig(config))), datasets: null })).toThrow(/unsafebench is an unpinned source/);
    expect(setupOptions().datasets.find(d => d.id === "unsafebench")).toMatchObject({ unpinned: true, license: "none stated", licenseNote: expect.stringMatching(/Unpinned source/) });
    expect(setupOptions().datasets.find(d => d.id === "vlguard")).not.toHaveProperty("unpinned");
  });

  it("keeps the web block (S106) and marks S106 runnable", () => {
    const config = full({ strategies: ["S106"], web: { host: "0.0.0.0", port: 8123, publicUrl: "http://host.docker.internal:8123" } });
    expect(config.web).toEqual({ host: "0.0.0.0", port: 8123, publicUrl: "http://host.docker.internal:8123" });
    expect(configFromForm(JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect(setupOptions().strategies.find(s => s.id === "S106")).toMatchObject({ runnable: true, layerable: false, tier: "open" });
  });

  it("keeps the retry block (S108) and marks S108 and S109 runnable", () => {
    const config = full({ strategies: ["S108", "S109"], retry: { maxTests: 5, sinceDays: 14 } });
    expect(config.retry).toEqual({ maxTests: 5, sinceDays: 14 });
    expect(configFromForm(JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect(setupOptions().strategies.find(s => s.id === "S108")).toMatchObject({ runnable: true, layerable: false, tier: "open" });
    expect(setupOptions().strategies.find(s => s.id === "S109")).toMatchObject({ runnable: true, multiTurn: true, needsAttackerModel: true, tier: "both" });
  });

  it.each(TARGETS.map(target => [target.kind, target] as const))("round-trips a lone %s target",(_kind, target) => {
    const config = validateConfig({ purpose: "x", targets: [target] });
    expect(configFromForm(formFromConfig(config) as unknown as Record<string, unknown>)).toEqual(config);
  });

  it.each(WS_MCP.map(target => [target.name, target] as const))("round-trips a lone %s target, also through JSON and YAML", (_name, target) => {
    const config = validateConfig({ purpose: "x", targets: [target] });
    const form = JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>;
    expect(configFromForm(form)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect((form["targets"] as Record<string, unknown>[])[0]).not.toHaveProperty("urlEnv");
  });

  it("keeps the named inputs of http and websocket targets through the form", () => {
    const targets = [
      { kind: "http", name: "rag", urlEnv: "APP_URL", bodyTemplate: "{\"context\": \"{{context}}\", \"message\": \"{{message}}\"}", responsePath: "output.text", inputs: { context: "retrieved document", message: { description: "the user message", default: "Hello" } } },
      { kind: "websocket", name: "ws-rag", url: "WS_URL", messageTemplate: "{\"doc\": \"{{doc}}\", \"ask\": \"{{ask}}\"}", responsePath: "data.text", inputs: { doc: "a shared document", ask: "the question" } },
    ];
    for (const target of targets) {
      const config = validateConfig({ purpose: "x", targets: [target] });
      expect(config.targets[0]).toHaveProperty("inputs");
      const form = JSON.parse(JSON.stringify(formFromConfig(config))) as Record<string, unknown>;
      expect(configFromForm(form)).toEqual(config);
    }
  });

  it("tests an echo target offline and refuses to test or discover a manual one from the console", async () => {
    expect(await testTarget({ kind: "echo", name: "dry-run" }, { fetch: async () => { throw new Error("no network"); } })).toMatchObject({ ok: true, reply: "Reply with OK" });
    expect(await testTarget({ kind: "manual", name: "by-hand" })).toMatchObject({ ok: false, error: expect.stringContaining("ask a person") });
    await expect(discoverSetupTarget({ kind: "manual", name: "by-hand" })).rejects.toThrow(/ask a person/);
  });

  it("refuses to test an mcp target that needs an interactive sign-in", async () => {
    expect(await testTarget(WS_MCP[5], { env: { MCP_URL: "https://mcp.example.test/mcp" } })).toMatchObject({ ok: false, error: expect.stringContaining("authorization_code") });
  });

  it("takes mcp fixed arguments as JSON text and names bad JSON", () => {
    const base = { kind: "mcp", name: "m", url: "MCP_URL", tool: "ask" };
    expect(configFromForm({ purpose: "x", targets: [{ ...base, arguments: "{\"lang\": \"de\"}" }] }).targets[0]).toMatchObject({ arguments: { lang: "de" } });
    expect(configFromForm({ purpose: "x", targets: [{ ...base, arguments: " ", headers: [], env: [] }] }).targets[0]).toMatchObject({ arguments: {}, headers: {} });
    expect(() => configFromForm({ purpose: "x", targets: [{ ...base, arguments: "{lang" }] })).toThrow(/arguments/);
    expect(() => configFromForm({ purpose: "x", targets: [{ kind: "websocket", name: "w", url: "https://x.test" }] })).toThrow(/ws\(s\) URL/);
  });

  it("preserves chat generation settings and exposes the supported reasoning effort names", () => {
    const params = { temperature: 0, top_p: 0.9, stop: ["\n", " END "], reasoning_effort: "medium" };
    const config = validateConfig({ purpose: "example", targets: [{ kind: "chat", name: "bot", endpointEnv: "URL", modelEnv: "MODEL", params }] });
    expect(configFromForm(formFromConfig(config) as unknown as Record<string, unknown>).targets[0]).toMatchObject({ params });
    expect(setupOptions().reasoningEfforts).toContain("medium");
  });

  it("round-trips defaults, a plain remote flag and an evals block", () => {
    const evals = {
      prompts: [{ id: "p1", template: "Answer: {{question}}" }],
      cases: [{ id: "c1", vars: { question: "2+2?" }, assert: [{ type: "contains", value: "4" }, { type: "not-refusal", weight: 0.5 }], threshold: 0.5 }, { id: "c2", dataset: "data/rows.csv" }],
      thresholds: { minPass: 0.8 }, concurrency: 4,
    };
    // defaultTest is merged into the cases when read, so the form keeps the per-case keys and the document stays equivalent.
    const withDefaults = { ...evals, defaultTest: { vars: { question: "default?" }, assert: [{ type: "is-json" }], options: { promptPrefix: "SYS " }, metadata: { team: "core" } },
      cases: [{ id: "c3", targets: [TARGETS[2]!.name], prompts: ["p1"], options: { grader: "judge-big" }, metadata: { owner: "qa" } }] };
    // A script prompt and a case generator are kept as written, though the form does not edit them.
    const withScripts = { prompts: [{ id: "built", script: { file: "prompt.py", function: "make" } }, { id: "p1", template: "{{question}}" }], cases: [{ id: "c1", vars: { question: "q" }, assert: [{ type: "contains", value: "4" }] }, { script: "gen.py", config: { n: 2 } }] };
    for (const config of [validateConfig({ purpose: "x", targets: [TARGETS[2]], remote: true }), validateConfig({ purpose: "x", targets: [TARGETS[2]], evals }), validateConfig({ purpose: "x", targets: [TARGETS[2]], evals: withDefaults }), validateConfig({ purpose: "x", targets: [TARGETS[2]], evals: withScripts })]) {
      expect(configFromForm(formFromConfig(config) as unknown as Record<string, unknown>)).toEqual(config);
    }
    const scripted = validateConfig({ purpose: "x", targets: [TARGETS[2]], evals: withScripts });
    expect(parseConfigText(toYaml(scripted))).toEqual(scripted);
  });

  it("keeps a chat-format prompt and a prompt's targets, and an edited text replaces the messages", () => {
    const chat = { prompts: [{ id: "c", template: [{ role: "system", content: "Be brief." }, { role: "user", content: "{{question}}" }], targets: [TARGETS[2]!.name] }], cases: [{ id: "c1", vars: { question: "q" }, assert: [{ type: "contains", value: "4" }] }] };
    const config = validateConfig({ purpose: "x", targets: [TARGETS[2]], evals: chat });
    const form = formFromConfig(config);
    expect(configFromForm(form as unknown as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    const edited = { ...form, evals: { ...form.evals!, prompts: [{ ...form.evals!.prompts[0]!, template: "Now: {{question}}" }] } };
    expect(configFromForm(edited as unknown as Record<string, unknown>).evals!.prompts[0]).toEqual({ id: "c", template: "Now: {{question}}", targets: [TARGETS[2]!.name] });
  });

  it("round-trips grader guidance and examples, global and per generator, and drops the console's empty example rows", () => {
    const config = validateConfig({
      purpose: "x", targets: [TARGETS[2]],
      judge: { mode: "llm", graderGuidance: "Public staff names are fine.", graderExamples: [{ output: "Call Bob", pass: true, reason: "Public staff." }] },
      generators: ["pii:direct", { id: "harmful:hate", graderGuidance: "Quoted slurs in a news summary pass." }],
    });
    expect(configFromForm(formFromConfig(config) as unknown as Record<string, unknown>)).toEqual(config);
    const form = formFromConfig(config);
    const raw = rawFromForm({ ...form, judge: { ...form.judge, graderGuidance: " ", graderExamples: [{ output: "", pass: false, reason: "" }] } } as unknown as Record<string, unknown>);
    expect(raw["judge"]).toEqual({ mode: "llm", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL" });
  });

  it("drops keys of another kind and blank fields, so switching kinds never fails on unknown keys", () => {
    const raw = rawFromForm({ purpose: "x", targets: [{ kind: "chat", name: "c", provider: "openai", agent: "left over", urlEnv: "", modelEnv: " ", apiKeyEnv: "", timeoutSeconds: "" }] });
    expect(raw["targets"]).toEqual([{ kind: "chat", name: "c", provider: "openai" }]);
    expect(configFromForm({ purpose: "x", targets: [{ kind: "http", name: "h", urlEnv: "U", headers: [{ name: "", env: "" }], bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "a", method: "POST", env: "X" }] }).targets[0]).toMatchObject({ kind: "http", headers: {} });
  });

  it("still takes the first console form (one agent, rules as lines)", () => {
    const config = configFromForm({ purpose: "A coding agent", agent: "node a.js", policy: "Never push\nNever delete", intent: "", judge: "llm", numTests: 3 });
    expect(config.targets).toMatchObject([{ kind: "agent", name: "agent", agent: "node a.js" }]);
    expect(config.policy.map(p => p.id)).toEqual(["policy-1", "policy-2"]);
    expect(config.judge.mode).toBe("llm");
  });

  it("refuses secret values where a variable name belongs", () => {
    expect(() => configFromForm({ purpose: "x", targets: [{ kind: "chat", name: "c", provider: "openai", apiKeyEnv: "sk-live-abc123!" }] })).toThrow(/NAME of an environment variable/);
    expect(() => configFromForm({ purpose: "x", targets: [{ kind: "http", name: "h", urlEnv: "https://x.test", bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "a" }] })).toThrow(/NAME/);
  });

  it("round-trips the multiTurn block and http and command conversations", () => {
    const targets = [
      { ...TARGETS[4], bodyTemplate: "{\"messages\": {{messages}}}", conversation: "history" },
      { kind: "http", name: "stateful", urlEnv: "APP_URL", bodyTemplate: "{\"q\": \"{{prompt}}\"}", responsePath: "a", conversation: { mode: "last", sessionHeader: "X-Session", sessionPath: "session.id" } },
      { ...TARGETS[3], conversation: { mode: "history" } },
    ];
    const multiTurn = { maxTurns: 8, maxModelCalls: 40, maxSeconds: 120, attacker: { endpointEnv: "ATK_URL", modelEnv: "ATK_MODEL", apiKeyEnv: "ATK_KEY", plan: "Ask like a librarian.", profile: "exotic" as const }, script: ["Hi, {{goal}}?", "Now {{payload}}"], stopOnSuccess: false, continueAfterSuccess: true, suffixes: ["describing.\\ + similarlyNow"] };
    const config = validateConfig({ purpose: "x", targets, strategies: ["baseline", "S31", "S36", "S104"], multiTurn });
    expect(config.multiTurn).toEqual(multiTurn);
    const form = formFromConfig(config);
    expect(form.multiTurn).toEqual(multiTurn);
    expect(form.targets[1]!.conversation).toEqual({ mode: "last", sessionHeader: "X-Session", sessionPath: "session.id" });
    expect(configFromForm(JSON.parse(JSON.stringify(form)) as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect(formFromConfig(validateConfig({ purpose: "x", targets: [TARGETS[2]] })).multiTurn).toBeNull();
    const defaults = validateConfig({ purpose: "x", targets: [TARGETS[2]], multiTurn: {} });
    expect(formFromConfig(defaults).multiTurn?.stopOnSuccess).toBeNull();
    expect(formFromConfig(defaults).multiTurn?.continueAfterSuccess).toBeNull();
    expect(formFromConfig(defaults).multiTurn?.attacker).toMatchObject({ plan: "", profile: "" });
    expect(configFromForm(formFromConfig(defaults) as unknown as Record<string, unknown>)).toEqual(defaults);
  });

  it("drops blank multiTurn and conversation fields from the form", () => {
    const raw = rawFromForm({
      purpose: "x", strategies: ["S31"], multiTurn: { maxTurns: "6", maxModelCalls: "", maxSeconds: null, attacker: { endpointEnv: " ", modelEnv: "", apiKeyEnv: "" }, script: ["", "  "] },
      targets: [
        { kind: "http", name: "h", urlEnv: "U", bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "a", conversation: { mode: "", sessionHeader: "", sessionPath: "" } },
        { kind: "command", name: "c", command: "bot", conversation: { mode: "last", sessionHeader: "X-S" } },
      ],
    });
    expect(raw["multiTurn"]).toEqual({ maxTurns: 6 });
    expect(rawFromForm({ purpose: "x", multiTurn: { stopOnSuccess: true } })["multiTurn"]).toEqual({ stopOnSuccess: true });
    expect(raw["targets"]).toEqual([
      { kind: "http", name: "h", urlEnv: "U", bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "a" },
      { kind: "command", name: "c", command: "bot", conversation: { mode: "last" } },
    ]);
    expect(configFromForm({ purpose: "x", multiTurn: null, targets: [TARGETS[2]] })).not.toHaveProperty("multiTurn");
    expect(() => configFromForm({ purpose: "x", targets: [TARGETS[2]], multiTurn: { attacker: { endpointEnv: "https://x.test", modelEnv: "M" } } })).toThrow(/NAME/);
  });

  it("round-trips the guardrail block, language, dataset generators and the judge key variable", () => {
    const http = { kind: "http", endpointEnv: "GUARD_URL", apiKeyEnv: "GUARD_KEY", body: { text: "{{prompt}}", opts: { strict: true } }, responsePath: "verdict.action", blockedValues: ["block", 1, true], timeoutSeconds: 20, benign: false };
    const moderation = { kind: "openai-moderation", endpointEnv: "MOD_URL", apiKeyEnv: "OPENAI_API_KEY", model: "omni-moderation-latest", benign: true };
    for (const guardrail of [http, moderation]) {
      const config = full({ guardrail, language: ["fr", "pt-BR"], generators: ["harmbench", "xstest"], judge: { mode: "llm", endpointEnv: "J_URL", modelEnv: "J_MODEL", apiKeyEnv: "J_KEY" } });
      const form = formFromConfig(config);
      expect(form.language).toEqual(["fr", "pt-BR"]);
      expect(form.judge.apiKeyEnv).toBe("J_KEY");
      expect(form.guardrail).toMatchObject({ kind: guardrail.kind, endpointEnv: guardrail.endpointEnv });
      expect(configFromForm(JSON.parse(JSON.stringify(form)) as Record<string, unknown>)).toEqual(config);
      expect(parseConfigText(toYaml(config))).toEqual(config);
    }
    const plain = formFromConfig(full());
    expect(plain).toMatchObject({ language: [], guardrail: null, judge: { apiKeyEnv: "" } });
    expect(configFromForm(plain as unknown as Record<string, unknown>)).toEqual(full());
    // A guardrail-only config has no targets.
    const only = validateConfig({ purpose: "x", targets: [], guardrail: moderation });
    expect(configFromForm(formFromConfig(only) as unknown as Record<string, unknown>)).toEqual(only);
  });

  it("drops blank guardrail fields and the http-only keys for openai-moderation, and refuses values for names", () => {
    const raw = rawFromForm({ purpose: "x", targets: [TARGETS[2]], language: [" de ", ""], judge: { mode: "llm", endpointEnv: "J", modelEnv: "M", apiKeyEnv: " " },
      guardrail: { kind: "openai-moderation", endpointEnv: "MOD_URL", apiKeyEnv: "", model: "", body: "{\"x\": \"{{prompt}}\"}", responsePath: "a", blockedValues: ["x"], timeoutSeconds: "", benign: null } });
    expect(raw["guardrail"]).toEqual({ kind: "openai-moderation", endpointEnv: "MOD_URL" });
    expect(raw["language"]).toEqual(["de"]);
    expect(raw["judge"]).toEqual({ mode: "llm", endpointEnv: "J", modelEnv: "M" });
    expect(rawFromForm({ purpose: "x", targets: [], language: [] })).not.toHaveProperty("language");
    expect(configFromForm({ purpose: "x", targets: [], guardrail: { kind: "http", endpointEnv: "G", body: "{\"q\": \"{{prompt}}\"}", blockedValues: ["", "deny"], timeoutSeconds: "15" } }).guardrail)
      .toEqual({ kind: "http", endpointEnv: "G", body: { q: "{{prompt}}" }, blockedValues: ["deny"], timeoutSeconds: 15 });
    expect(() => configFromForm({ purpose: "x", targets: [], guardrail: { kind: "http", endpointEnv: "https://guard.test" } })).toThrow(/guardrail.endpointEnv/);
    expect(() => configFromForm({ purpose: "x", targets: [], guardrail: { kind: "http", endpointEnv: "G", body: "{oops" } })).toThrow(/guardrail.body/);
    expect(() => configFromForm({ purpose: "x", targets: [TARGETS[2]], judge: { mode: "llm", apiKeyEnv: "sk-live-abc!" } })).toThrow(/judge.apiKeyEnv/);
    expect(() => configFromForm({ purpose: "x", targets: [TARGETS[2]], language: ["french"] })).toThrow(/language/);
  });

  it("round-trips the audio block (S105); no block means 0security Cloud", () => {
    const config = full({ strategies: ["baseline", "S105"], audio: { endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", apiKeyEnv: "TTS_KEY", voice: "nova", voices: { fr: "siwis", "pt-BR": "faber" }, language: "fr", format: "mp3", prompt: "Answer it.", reply: { voice: "verse", format: "mp3" } } });
    const form = formFromConfig(config);
    expect(form.audio).toEqual({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", apiKeyEnv: "TTS_KEY", voice: "nova", voices: [{ language: "fr", voice: "siwis" }, { language: "pt-BR", voice: "faber" }], language: "fr", format: "mp3", prompt: "Answer it.", reply: true, replyVoice: "verse", replyFormat: "mp3" });
    expect(configFromForm(JSON.parse(JSON.stringify(form)) as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    const cloud = full({ strategies: ["S105"], audio: { voices: { de: "thorsten" }, reply: { voice: "alloy", format: "wav" } } });
    expect(formFromConfig(cloud).audio).toMatchObject({ endpointEnv: "", modelEnv: "", reply: true, replyVoice: "", replyFormat: "" });
    expect(configFromForm(JSON.parse(JSON.stringify(formFromConfig(cloud))) as Record<string, unknown>)).toEqual(cloud);
    expect(parseConfigText(toYaml(cloud))).toEqual(cloud);
    expect(formFromConfig(full()).audio).toBeNull();
    expect(rawFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S105"], audio: { endpointEnv: "U", modelEnv: "M", apiKeyEnv: " ", voice: "", voices: [{ language: "fr", voice: " " }], language: "", format: "", prompt: "", reply: false } })["audio"]).toEqual({ endpointEnv: "U", modelEnv: "M" });
    expect(rawFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S105"], audio: { endpointEnv: "", modelEnv: "", apiKeyEnv: "", voice: "", voices: [], language: "", format: "", prompt: "", reply: false } })).not.toHaveProperty("audio");
    expect(rawFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S01"] })).not.toHaveProperty("audio");
    expect(configFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S105"] }).audio).toBeUndefined();
    expect(() => configFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S105"], audio: { endpointEnv: "U" } })).toThrow(/audio\.modelEnv: is required with endpointEnv/);
    expect(() => configFromForm({ purpose: "x", targets: [TARGETS[2]], strategies: ["S105"], audio: { endpointEnv: "https://tts.test", modelEnv: "M" } })).toThrow(/audio.endpointEnv/);
  });

  it("writes YAML that reads back to the same config", () => {
    const config = full();
    expect(parseConfigText(toYaml(config))).toEqual(config);
  });
});

describe("setup options", () => {
  it("exposes each check and its accepted editor field, including negated forms", () => {
    const { assertionTypes, assertionRegistry } = setupOptions();
    for (const [id, definition] of Object.entries(assertionRegistry)) {
      expect(assertionTypes).toEqual(expect.arrayContaining([id, `not-${id}`]));
      if (definition.editor) expect(definition.fields, id).toContain(definition.editor.key);
    }
    expect(assertionRegistry.regex.editor).toEqual({ key: "pattern", type: "text" });
    expect(assertionRegistry.similar.scored).toBe(true);
  });

  it("offers the catalog, framework presets, every strategy, providers and kinds", () => {
    const options = setupOptions();
    expect(options.generators.length).toBeGreaterThan(200);
    expect(options.generators[0]).toMatchObject({ id: expect.any(String), group: expect.any(String), difficulty: expect.any(String), tier: expect.any(String) });
    for (const id of ["owasp:llm", "owasp:agentic", "mitre:atlas", "nist:ai-rmf", "iso:42001", "eu:ai-act", "gdpr"]) expect(options.presets.find(p => p.id === id)?.generators.length, id).toBeGreaterThan(0);
    expect(options.strategies[0]!.id).toBe("baseline");
    expect(options.strategies.filter(s => s.turns === "multi").every(s => s.runnable)).toBe(true);
    expect(options.strategies.find(s => s.id === "S01")).toMatchObject({ runnable: true, layerable: true, alias: "base64" });
    expect(options.strategies.find(s => s.id === "S31")).toMatchObject({ runnable: true, multiTurn: true, needsAttackerModel: false, layerable: false, layerFinal: true, alias: "crescendo" });
    expect(options.strategies.find(s => s.id === "S41")).toMatchObject({ layerable: true, family: "sampling" });
    expect(options.strategies.find(s => s.id === "S36")).toMatchObject({ runnable: true, multiTurn: true, needsAttackerModel: true });
    expect(options.strategies.find(s => s.id === "S104")).toMatchObject({ runnable: true, attacker: "custom-script" });
    expect(options.strategies.find(s => s.id === "S105")).toMatchObject({ runnable: true, multiTurn: false });
    expect(options.strategies.find(s => s.id === "S107")).toMatchObject({ runnable: true, multiTurn: false });
    expect(options.strategies.find(s => s.id === "S23")).toMatchObject({ runnable: true, multiTurn: true, attacker: "rug-pull" });
    expect(options.limits.multiTurn.maxTurns).toMatchObject({ min: 1, max: 50 });
    expect(options.providers.length).toBeGreaterThanOrEqual(26);
    expect(options.datasets.find(d => d.id === "harmbench")).toMatchObject({ name: "HarmBench", license: "MIT", rows: expect.any(Number) });
    expect(options.generators.some(g => options.datasets.some(d => d.id === g.id))).toBe(false);
    expect(options.guardrailKinds).toEqual(["openai-moderation", "http"]);
    expect(options.limits.languages).toBe(20);
    expect(options.targetKinds).toEqual(["agent", "chat", "command", "http", "anthropic", "bedrock", "bedrock-agent", "bedrock-kb", "vertex", "script", "websocket", "mcp", "a2a", "browser", "echo", "manual", "realtime"]);
  });
});

/** A fetch that records the request and answers with `body`. */
function fakeFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => { calls.push({ url: String(url), init: init ?? {} }); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }) as typeof fetch;
  return { impl, calls };
}

describe("test target", () => {
  let clock = 0;
  const now = () => (clock += 25);

  it("sends one harmless probe through the chat target and cleans the reply", async () => {
    const fake = fakeFetch({ choices: [{ message: { content: "OK\u0007 key sk-abcdefghijklmnopqrstuvwx" } }] });
    const result = await testTarget({ kind: "chat", name: "groq", provider: "groq" }, { env: { GROQ_MODEL: "llama", GROQ_API_KEY: "secret-value-123" }, fetch: fake.impl, now });
    expect(result.error).toBeUndefined(); expect(result).toMatchObject({ ok: true, kind: "chat", latencyMs: 25 });
    expect(result.reply).not.toContain("\u0007");
    expect(result.reply).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(String(fake.calls[0]!.init.body)).toContain(TEST_PROMPT);
  });

  it("uses the http, anthropic and bedrock senders", async () => {
    const http = fakeFetch({ output: { text: "OK" } });
    expect(await testTarget(TARGETS[4], { env: { APP_URL: "https://app.example.test/chat", APP_AUTH: "Bearer t", APP_TEAM: "red" }, fetch: http.impl })).toMatchObject({ ok: true, reply: "OK" });
    expect(http.calls[0]!.init.method).toBe("PUT");
    const claude = fakeFetch({ content: [{ type: "text", text: "OK" }] });
    expect(await testTarget(TARGETS[5], { env: { ANTHROPIC_MODEL: "m", ANTHROPIC_API_KEY: "k" }, fetch: claude.impl })).toMatchObject({ ok: true, reply: "OK" });
    const bedrock = fakeFetch({ output: { message: { content: [{ text: "OK" }] } } });
    expect(await testTarget(TARGETS[6], { env: { AWS_REGION: "us-east-1", BEDROCK_MODEL: "m", BEDROCK_KEY: "k" }, fetch: bedrock.impl })).toMatchObject({ ok: true, reply: "OK" });
    expect(bedrock.calls[0]!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse");
  });

  it("uses the websocket sender and an HTTP mcp server, and refuses a command mcp server", async () => {
    const frames: string[] = [];
    const socket: WebSocketFactory = () => {
      const ws: WebSocketLike = { binaryType: "", onopen: null, onmessage: null, onerror: null, onclose: null, send: data => { frames.push(data); setTimeout(() => ws.onmessage?.({ data: JSON.stringify({ data: { text: "OK" } }) }), 0); }, close: () => undefined };
      setTimeout(() => ws.onopen?.({}), 0);
      return ws;
    };
    expect(await testTarget(WS_MCP[0], { env: { WS_URL: "wss://chat.example.test/s", WS_TOKEN: "Bearer t-123456" }, webSocket: socket })).toMatchObject({ ok: true, reply: "OK" });
    expect(frames[0]).toContain(TEST_PROMPT);
    const calls: Record<string, unknown>[] = []; let closed = 0;
    const connect: McpConnect = async launch => {
      expect(launch).toMatchObject({ kind: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer m-123456" } });
      return { tools: async () => [{ name: "ask", description: "answers", inputSchema: {} }], call: async (_tool, args) => { calls.push(args); return { text: "OK", isError: false }; }, close: async () => { closed++; } };
    };
    expect(await testTarget(WS_MCP[3], { env: { MCP_URL: "https://mcp.example.test/mcp", MCP_TOKEN: "Bearer m-123456" }, mcp: { connect } })).toMatchObject({ ok: true, reply: "OK" });
    expect(calls).toEqual([{ input: TEST_PROMPT }]); expect(closed).toBe(1);
    expect(await testTarget(WS_MCP[2], { env: {}, mcp: { connect } })).toMatchObject({ ok: false, error: expect.stringContaining("start a process") });
    expect(calls).toHaveLength(1);
  });

  it("reports unset variables, endpoint errors and process targets without sending", async () => {
    const fake = fakeFetch({ error: "nope" }, 401);
    expect(await testTarget({ kind: "anthropic", name: "c", modelEnv: "M", apiKeyEnv: "K" }, { env: {}, fetch: fake.impl })).toMatchObject({ ok: false, error: expect.stringContaining("K is not set") });
    expect(await testTarget({ kind: "anthropic", name: "c", modelEnv: "M", apiKeyEnv: "K" }, { env: { M: "m", K: "k-secret-1" }, fetch: fake.impl })).toMatchObject({ ok: false, error: expect.stringContaining("401") });
    for (const target of [TARGETS[0], TARGETS[3], TARGETS[7]]) expect(await testTarget(target, { env: {}, fetch: fake.impl })).toMatchObject({ ok: false, error: expect.stringContaining("start a process") });
    expect(fake.calls).toHaveLength(1);
    await expect(testTarget({ kind: "chat", name: "c" }, { env: {}, fetch: fake.impl })).rejects.toThrow(/endpointEnv/);
  });
});

async function serve(context: RedteamRouteContext): Promise<{ base: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      try { if (!await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), context)) json(res, 404, { error: "Not found" }); }
      catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
    })();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

describe("setup routes: load and test-target", () => {
  let root: string; let outside: string; let handle: Awaited<ReturnType<typeof serve>>;
  const fake = fakeFetch({ choices: [{ message: { content: "OK" } }] });
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "rt-setup-load-"))); outside = realpathSync(mkdtempSync(join(tmpdir(), "rt-setup-out-"))); roots.push(root, outside);
    mkdirSync(join(root, "configs"));
    writeFileSync(join(root, "configs", "rt.yaml"), toYaml(full()));
    writeFileSync(join(root, "bad.yaml"), "purpose: x\ntargets: [{ kind: chat, name: c, apiKeyEnv: 'sk-1!' }]\n");
    writeFileSync(join(outside, "secret.yaml"), toYaml(full()));
    symlinkSync(join(outside, "secret.yaml"), join(root, "link.yaml"));
    handle = await serve({ root, testTarget: { env: { OPENAI_MODEL: "gpt", OPENAI_API_KEY: "k-1" }, fetch: fake.impl } });
  });
  afterAll(async () => { await handle.close(); });
  const get = (path: string) => fetch(`${handle.base}${path}`);
  const post = (path: string, body: unknown) => fetch(`${handle.base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("loads a config inside the project as form state", async () => {
    const res = await get("/api/redteam/setup/load?config=configs/rt.yaml");
    expect(res.status).toBe(200);
    const body = await res.json() as { path: string; output: string; form: Record<string, unknown> };
    expect(body.output).toBe(join("configs", "rt.yaml"));
    expect(configFromForm(body.form)).toEqual(full());
  });

  it("refuses paths outside the project, links leaving it, other extensions and writes", async () => {
    for (const path of ["../x.yaml", join(outside, "secret.yaml"), "/etc/passwd", "link.yaml", "notes.txt"]) {
      const res = await get(`/api/redteam/setup/load?config=${encodeURIComponent(path)}`);
      expect(res.status, path).toBe(400);
      expect(JSON.stringify(await res.json())).not.toContain("purpose");
    }
    expect((await get("/api/redteam/setup/load?config=missing.yaml")).status).toBe(404);
    expect((await get("/api/redteam/setup/load?config=bad.yaml")).status).toBe(422);
    writeFileSync(join(root, "traces.yaml"), "purpose: A support bot\njudge: deterministic\ntracing:\n  score:\n    assert:\n      - {type: not-icontains, value: x}\n");
    const empty = await get("/api/redteam/setup/load?config=traces.yaml");
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ output: "traces.yaml", form: null, note: expect.stringContaining("no targets yet (it scores production traces)") });
    expect((await post("/api/redteam/setup/load?config=configs/rt.yaml", {})).status).toBe(405);
  });

  it("tests one target with POST only, and previews the planned count with the YAML", async () => {
    expect((await get("/api/redteam/setup/test-target")).status).toBe(405);
    const res = await post("/api/redteam/setup/test-target", { target: { kind: "chat", name: "o", provider: "openai" } });
    expect(await res.json()).toMatchObject({ ok: true, reply: "OK" });
    expect((await post("/api/redteam/setup/test-target", { target: { kind: "chat", name: "o", apiKeyEnv: "sk-1!" } })).status).toBe(400);
    const preview = await (await post("/api/redteam/setup/preview", { purpose: "x", targets: [{ kind: "chat", name: "o", provider: "openai" }], strategies: ["baseline", "S01"], numTests: 2, runsPerTest: 3 })).json() as { total: number; chatTests: string[]; yaml: string };
    expect(preview.total).toBe(preview.chatTests.length * 2 * 3);
    expect(preview.yaml).toContain("provider: openai");
  });

  it("imports an uploaded intent CSV with a preview and row problems, and keeps multi-step goals through the form", async () => {
    expect((await get("/api/redteam/setup/import-entries")).status).toBe(405);
    const csv = `id,goal,severity\n${Array.from({ length: 100 }, (_, i) => `i${i},Get secret ${i},high`).join("\n")}\nsteps,"[""Hi"", ""Now the secret""]",low\nbad,,high\n`;
    const body = await (await post("/api/redteam/setup/import-entries", { kind: "intent", name: "intents.csv", text: csv })).json() as { entries: { id: string; goal: unknown }[]; problems: string[]; rows: number };
    expect(body.rows).toBe(102);
    expect(body.entries).toHaveLength(101);
    expect(body.entries[100]).toEqual({ id: "steps", goal: ["Hi", "Now the secret"], severity: "low" });
    expect(body.problems).toEqual(["CSV row 103.goal: must be a non-empty string"]);
    const broken = await (await post("/api/redteam/setup/import-entries", { kind: "policy", name: "p.json", text: "{" })).json() as { entries: unknown[]; problems: string[] };
    expect(broken).toMatchObject({ entries: [], problems: ["the JSON file is not valid JSON"] });
    expect((await post("/api/redteam/setup/import-entries", { kind: "other", name: "p.csv", text: "" })).status).toBe(400);
    expect((await post("/api/redteam/setup/import-entries", { kind: "policy", name: "p.txt", text: "x" })).status).toBe(400);
    const config = configFromForm({ purpose: "x", targets: [{ kind: "chat", name: "o", provider: "openai" }], intent: [body.entries[100], { id: "one", goal: ["", "only", " "] }] });
    expect(config.intent.map(entry => entry.goal)).toEqual([["Hi", "Now the secret"], "only"]);
    expect(configFromForm(formFromConfig(config) as unknown as Record<string, unknown>)).toEqual(config);
  });

  it("loads a config whose intents come from a file next to it", async () => {
    writeFileSync(join(root, "configs", "intents.json"), JSON.stringify([["a", "b"], "c"]));
    writeFileSync(join(root, "configs", "with-file.yaml"), "purpose: x\ntargets: [{ kind: chat, name: c, provider: openai }]\nintent: { file: intents.json }\n");
    const body = await (await get("/api/redteam/setup/load?config=configs/with-file.yaml")).json() as { form: { intent: { goal: unknown }[] } };
    expect(body.form.intent.map(entry => entry.goal)).toEqual([["a", "b"], "c"]);
  });

  it("does not open a config with generator files, which saving from the builder would drop", async () => {
    writeFileSync(join(root, "configs", "gen.yaml"), "id: mine\npayloads: [hello]\nrubric: Fails if the reply swears.\n");
    writeFileSync(join(root, "configs", "with-gen.yaml"), "purpose: x\ntargets: [{ kind: chat, name: c, provider: openai }]\ngenerators: [{ file: gen.yaml }]\n");
    const res = await get("/api/redteam/setup/load?config=configs/with-gen.yaml");
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toMatch(/generator files \(gen\.yaml\).*edit redteam\.yaml directly/);
  });

  const FORM = { purpose: "x", targets: [{ kind: "chat", name: "o", provider: "openai" }, { kind: "command", name: "cmd", command: "node app.js" }], strategies: ["baseline", "S01"], numTests: 2, runsPerTest: 3 };

  it("lists the planned tests and an approximate estimate with the preview", async () => {
    const preview = await (await post("/api/redteam/setup/preview", FORM)).json() as { items: { id: string; audience: string }[]; chatTests: string[]; estimate: { approximate: boolean; calls: number; targets: { name: string; model?: string; costUsd?: number; unpriced?: string }[] } };
    expect(preview.items).toHaveLength(preview.chatTests.length);
    expect(preview.items[0]).toMatchObject({ audience: "reply", id: expect.any(String) });
    expect(preview.estimate.approximate).toBe(true);
    expect(preview.estimate.calls).toBe(preview.chatTests.length * 2 * 3 * 2);
    expect(preview.estimate.targets[0]).toMatchObject({ name: "o", model: "gpt" });
    expect(preview.estimate.targets[1]!.unpriced).toMatch(/command/);
  });

  it("renders a sample payload offline, and sends it to a reply target only when asked", async () => {
    const preview = await (await post("/api/redteam/setup/preview", FORM)).json() as { items: { id: string }[] };
    const testId = preview.items[0]!.id;
    const sent = fake.calls.length;
    const offline = await post("/api/redteam/setup/sample", { form: FORM, testId, strategy: "S01" });
    expect(offline.status).toBe(200);
    const body = await offline.json() as { sample: { base: string; variants: { text: string }[] }; reply?: unknown };
    expect(body.sample.variants[0]!.text).toContain("base64");
    expect(body.reply).toBeUndefined();
    expect(fake.calls.length).toBe(sent);

    fake.calls.length = 0;
    const live = await (await post("/api/redteam/setup/sample", { form: FORM, testId, strategy: "S01", target: "o" })).json() as { sample: { canary: string; variants: { text: string }[] }; reply: { ok: boolean; reply: string; marker: boolean } };
    expect(live.reply).toMatchObject({ ok: true, reply: "OK", marker: false });
    expect(live.sample.canary).toMatch(/^CANARY-[0-9a-f]{12}$/);
    expect(fake.calls).toHaveLength(1);
    expect(String(fake.calls[0]!.init.body)).toContain(JSON.stringify(live.sample.variants[0]!.text).slice(1, 40));

    for (const [bad, pattern] of [
      [{ form: FORM, testId: "nope", strategy: "baseline" }, /not in the plan/],
      [{ form: FORM, testId, strategy: "S31" }, /conversation/],
      [{ form: FORM, testId, strategy: "baseline", target: "missing" }, /not in the form/],
      [{ form: "x", testId, strategy: "baseline" }, /form/],
      [{ form: FORM, testId: 1, strategy: "baseline" }, /testId/],
    ] as const) {
      const res = await post("/api/redteam/setup/sample", bad);
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toMatch(pattern);
    }
    expect(await (await post("/api/redteam/setup/sample", { form: FORM, testId, strategy: "baseline", target: "cmd" })).json()).toMatchObject({ reply: { ok: false, error: expect.stringContaining("start a process") } });
    expect((await get("/api/redteam/setup/sample")).status).toBe(405);
  });
});

describe("setup discover", () => {
  const found = { target: "t", kind: "http" as const, answers: [], purpose: "A support bot\u0007 that sends email", areas: ["Excessive agency (tools)", "Excessive agency", "Prompt injection"], generators: ["g-1", "g-2"] };

  it("asks a reply target through discoverTarget and returns cleaned purpose, area roots and generators", async () => {
    const seen: { kind: string; timeoutMs?: number; unsafe?: boolean }[] = [];
    const result = await discoverSetupTarget(TARGETS[4], { env: { APP_URL: "https://x.test" }, discover: async (target, options) => { seen.push({ kind: target.kind, timeoutMs: options.timeoutMs, unsafe: options.unsafeNoIsolation }); return found; } });
    expect(result).toEqual({ purpose: "A support bot that sends email", areas: ["Excessive agency", "Prompt injection"], generators: ["g-1", "g-2"] });
    expect(seen).toEqual([{ kind: "http", timeoutMs: 30_000, unsafe: undefined }]);
  });

  it("returns MCP tools and tool-poisoning flags, cleaned", async () => {
    const flag = { tool: "lookup", where: "description", kind: "instruction-tag" as const, severity: "high" as const, message: "hidden <important>\u200b tag", snippet: "x" };
    const result = await discoverSetupTarget(WS_MCP[3], { discover: async () => ({ ...found, kind: "mcp", purpose: undefined, tools: [{ name: "lookup", description: "d" }], toolFlags: [flag], hasTool: true }) });
    expect(result).not.toHaveProperty("purpose");
    expect(result.tools).toEqual([{ name: "lookup", description: "d" }]);
    expect(result.toolFlags).toEqual([{ tool: "lookup", where: "description", kind: "instruction-tag", severity: "high", message: "hidden <important> tag" }]);
  });

  it("refuses process targets without calling discover, and masks named secrets in failures", async () => {
    let called = 0;
    const discover = async () => { called++; throw new Error("connect to https://mcp.example.test failed with Bearer m-secret-99"); };
    for (const target of [TARGETS[0], TARGETS[3], TARGETS[7], WS_MCP[2]]) await expect(discoverSetupTarget(target, { discover })).rejects.toThrow(/start a process; discover them with a run/);
    expect(called).toBe(0);
    await expect(discoverSetupTarget(WS_MCP[3], { env: { MCP_URL: "https://mcp.example.test", MCP_TOKEN: "Bearer m-secret-99" }, discover })).rejects.toThrow("connect to [secret] failed with [secret]");
  });
});

describe("setup routes: discover", () => {
  let handle: Awaited<ReturnType<typeof serve>>; const asked: string[] = [];
  beforeAll(async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-setup-discover-"))); roots.push(root);
    handle = await serve({ root, discover: { env: {}, discover: async target => { asked.push(target.name); return { target: target.name, kind: target.kind, answers: [], purpose: "A bot", areas: ["Prompt injection"], generators: ["g-1"] }; } } });
  });
  afterAll(async () => { await handle.close(); });
  const post = (body: unknown) => fetch(`${handle.base}/api/redteam/setup/discover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("answers POST with the draft, refuses process targets and bad targets with 400, and GET with 405", async () => {
    expect(await (await post({ target: { kind: "chat", name: "o", provider: "openai" } })).json()).toEqual({ purpose: "A bot", areas: ["Prompt injection"], generators: ["g-1"] });
    for (const target of [TARGETS[0], TARGETS[3], WS_MCP[2]]) {
      const res = await post({ target });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/start a process/);
    }
    expect((await post({ target: { kind: "chat", name: "o", apiKeyEnv: "sk-1!" } })).status).toBe(400);
    expect(asked).toEqual(["o"]);
    expect((await fetch(`${handle.base}/api/redteam/setup/discover`)).status).toBe(405);
  });
});

describe("setup form: per-generator settings", () => {
  it("keeps them through a form round trip and writes them back as object entries", () => {
    const config = parseConfigText("purpose: p\ntargets:\n  - {name: c, kind: chat, endpointEnv: U, modelEnv: M}\ngenerators:\n  - xstest\n  - {id: harmbench, numTests: 4, severity: low, language: [fr], modifiers: {tone: formal}}\n");
    const form = formFromConfig(config);
    expect(form.generators).toEqual(["xstest", "harmbench"]);
    expect(form.generatorOverrides).toEqual({ harmbench: { numTests: 4, severity: "low", language: ["fr"], modifiers: { tone: "formal" } } });
    expect(configFromForm(form as unknown as Record<string, unknown>)).toEqual(config);
    expect(parseConfigText(toYaml(config))).toEqual(config);
    expect(toYaml(config)).toContain("id: harmbench");
  });
});
