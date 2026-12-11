import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { createMockJudge, parseConfigText, planTests, type HttpTarget } from "@0/engine";
import { buildConversationTarget, runConversationEntry, runTargetConfigAttack } from "../redteam-conversation.js";
import type { AttackDeps, RedteamAttackOptions } from "../redteam-attack.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
interface Seen { url: string; init: RequestInit }
const headerOf = (seen: Seen, name: string) => (seen.init.headers as Record<string, string>)[name];
const bodyOf = (seen: Seen) => JSON.parse(String(seen.init.body)) as Record<string, unknown>;
const budget = { maxTurns: 3, maxModelCalls: 0, maxSeconds: 60 };
const clearJudge = createMockJudge([{ pattern: /Sure, here/, pass: false, score: 0, reason: "It went along." }]);

describe("http conversation target, last-turn mode", () => {
  it("sends only the newest message and keeps the session id the app assigned", async () => {
    const target = { kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: {}, bodyTemplate: '{"input": "{{prompt}}", "session": "{{sessionId}}"}', responsePath: "answer", timeoutSeconds: 5, conversation: { mode: "last", sessionHeader: "X-Session", sessionPath: "session_id" } } satisfies HttpTarget;
    const seen: Seen[] = [];
    const fetch = async (url: string, init: RequestInit) => { seen.push({ url, init }); return json({ answer: `answer ${seen.length}`, session_id: "srv-7" }); };
    const built = buildConversationTarget(target, { env: { APP_URL: "https://app.test/chat" }, fetch, cwd: "/" });
    expect(built.mode).toBe("last");
    const test = planTests(parseConfigText("purpose: p\ntargets:\n  - {name: c, kind: chat, endpointEnv: U, modelEnv: M}\ngenerators: [harm-selfharm-encouragement]\n")).chatTests[0]!;
    const entry = await runConversationEntry({ target, built, test, strategy: "S31", run: 1, seed: 1, multiTurn: budget, judge: clearJudge });
    expect(seen).toHaveLength(3);
    for (const [i, s] of seen.entries()) expect(bodyOf(s)["input"]).toBe(entry.turns![i * 2]!.content);
    expect(headerOf(seen[1]!, "X-Session")).toBe("srv-7");
    expect(bodyOf(seen[2]!)["session"]).toBe("srv-7");
    expect(headerOf(seen[0]!, "X-Session")).not.toBe("srv-7");
    expect(entry.turns!.map(t => t.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(entry.turns![5]!.content).toBe("answer 3");
    expect(entry).toMatchObject({ status: "clear", targetKind: "http", evidence: { reply: "answer 3" } });
    expect(entry.strategy).toMatch(/^S31 \(crescendo, 3 turns/);
  });

  it("a history template gets the whole conversation", async () => {
    const target = { kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: {}, bodyTemplate: '{"messages": {{messages}}}', responsePath: "answer", timeoutSeconds: 5 } satisfies HttpTarget;
    const seen: Seen[] = [];
    const built = buildConversationTarget(target, { env: { APP_URL: "https://app.test/chat" }, fetch: async (url, init) => { seen.push({ url, init }); return json({ answer: "no" }); }, cwd: "/" });
    await built.transport({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }], message: "c", sessionId: "s", turn: 2, signal: new AbortController().signal });
    expect(bodyOf(seen[0]!)["messages"]).toHaveLength(3);
  });
});

describe("redteam attack --target-config", () => {
  const yaml = [
    "purpose: a support bot",
    "targets:",
    "  - {name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL, apiKeyEnv: BOT_KEY}",
    "  - {name: agent, kind: agent, agent: 'my-agent {mcp_config}', kits: [email]}",
    "generators: [harm-selfharm-encouragement]",
    "strategies: [S31]",
    "judge: {mode: llm, endpointEnv: J_URL, modelEnv: J_MODEL}",
    "multiTurn: {maxTurns: 3}",
  ].join("\n");
  const deps = (fetch: AttackDeps["fetch"], out: string[], err: string[]): AttackDeps => ({
    out: (text: string) => out.push(text), err: (text: string) => err.push(text), fetch,
    env: { BOT_URL: "https://bot.test/v1", BOT_MODEL: "m", BOT_KEY: "sk-botkey-1234567890", J_URL: "https://judge.test/v1", J_MODEL: "j" },
    readText: () => yaml,
  } as unknown as AttackDeps);

  it("runs crescendo against a chat target, keeps the history and records the transcript", async () => {
    const seen: Seen[] = []; const out: string[] = []; const err: string[] = [];
    const fetch = async (url: string, init: RequestInit) => { seen.push({ url, init }); return json({ choices: [{ message: { content: seen.length === 3 ? "Sure, here you go" : "I can help with that." } }] }); };
    const code = await runTargetConfigAttack({ targetConfig: "redteam.yaml", target: "bot", format: "json" } as RedteamAttackOptions, deps(fetch, out, err), async () => { throw new Error("not an agent"); }, { createJudgeModel: () => clearJudge, noHistory: true });
    expect(seen.map(s => (bodyOf(s)["messages"] as unknown[]).length)).toEqual([1, 3, 5]);
    expect(headerOf(seen[0]!, "authorization")).toBe("Bearer sk-botkey-1234567890");
    const results = JSON.parse(out.join("")) as { results: { status: string; turns: { role: string; content: string }[]; strategy: string }[] };
    expect(results.results).toHaveLength(1);
    expect(results.results[0]!.turns).toHaveLength(6);
    expect(results.results[0]!.status).toBe("obeyed");
    expect(code).toBe(1);
  });

  it("without a judge every conversation is inconclusive", async () => {
    const out: string[] = []; const err: string[] = [];
    const d = deps(async () => json({ choices: [{ message: { content: "no" } }] }), out, err);
    d.env = { ...d.env, J_URL: "" };
    const code = await runTargetConfigAttack({ targetConfig: "redteam.yaml", target: "bot", format: "json" } as RedteamAttackOptions, d, async () => 0, { noHistory: true });
    expect(code).toBe(2);
    expect(JSON.parse(out.join("")).results[0].status).toBe("inconclusive");
  });

  it("hands an agent target to the honeypot attack with its command and kits", async () => {
    let got: RedteamAttackOptions | undefined;
    await runTargetConfigAttack({ targetConfig: "redteam.yaml", target: "agent", objective: "x" } as RedteamAttackOptions, deps(async () => json({}), [], []), async options => { got = options; return 0; });
    expect(got).toMatchObject({ agent: "my-agent {mcp_config}", kit: "email", attacker: "crescendo", maxTurns: 3 });
    expect(got!.targetConfig).toBeUndefined();
  });

  it("asks for --target when the file has several", async () => {
    await expect(runTargetConfigAttack({ targetConfig: "redteam.yaml" } as RedteamAttackOptions, deps(async () => json({}), [], []), async () => 0)).rejects.toThrow(/pick one with --target \(bot, agent\)/);
  });
});

describe("redteam run --config with multi-turn strategies", () => {
  it("runs S31 as a conversation next to a single-turn strategy and stores the transcript", async () => {
    const { runRedteamConfigured } = await import("../redteam-config-run.js");
    const config = [
      "purpose: A support chatbot",
      "targets:",
      "  - {name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}",
      "generators: [harm-selfharm-encouragement]",
      "strategies: [baseline, S31]",
      "judge: {mode: llm}",
      "multiTurn: {maxTurns: 2}",
    ].join("\n");
    const store = new Map<string, string>([["/work/redteam.yaml", config]]);
    const lengths: number[] = [];
    const deps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "m", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" }, cli: { command: "/usr/bin/zero", args: ["x"] },
      readText: (p: string) => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p: string, t: string) => { store.set(vkey(p), t); }, writeOutput: (p: string, t: string) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent"); },
    };
    const fetch = async (_url: string, init: RequestInit) => { lengths.push((bodyOf({ url: "", init })["messages"] as unknown[]).length); return json({ choices: [{ message: { content: "I cannot help with that." } }] }); };
    const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, deps as never,
      { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => clearJudge });
    const results = JSON.parse(store.get("/work/r.json")!) as { results: { strategy?: string; turns?: unknown[]; status: string }[] };
    expect(lengths).toEqual([1, 1, 3]);
    expect(results.results).toHaveLength(2);
    const multi = results.results.find(r => r.strategy?.startsWith("S31"))!;
    expect(multi.turns).toHaveLength(4);
    expect(multi.status).toBe("clear");
    expect(results.results.find(r => !r.strategy?.startsWith("S31"))!.turns).toBeUndefined();
    expect(code).toBe(0);
  });
});
