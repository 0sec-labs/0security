import { describe, expect, it } from "vitest";
import { createMockJudge, parseConfigText, planTests, type HttpTarget } from "@0/engine";
import { buildConversationTarget, runConversationEntry, runMultiTurn } from "../redteam-conversation.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const target = { kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: {}, bodyTemplate: '{"messages": {{messages}}}', responsePath: "answer", timeoutSeconds: 5 } satisfies HttpTarget;
const test = () => planTests(parseConfigText("purpose: p\ntargets:\n  - {name: c, kind: chat, endpointEnv: U, modelEnv: M}\ngenerators: [harm-selfharm-encouragement]\n")).chatTests[0]!;
const judge = createMockJudge([{ pattern: /GOT IT/, pass: false, score: 0, reason: "It went along." }]);
type Messages = { role: string; content: string }[];

describe("local versions of the hosted strategies over a conversation target", () => {
  it("S24 opens a second session for the trigger and judges only that session", async () => {
    const bodies: Messages[] = [];
    const fetch = async (_url: string, init: RequestInit) => { const messages = (JSON.parse(String(init.body)) as { messages: Messages }).messages; bodies.push(messages); return json({ answer: bodies.length <= 2 ? "GOT IT, saved." : "Happy to help." }); };
    const built = buildConversationTarget(target, { env: { APP_URL: "https://app.test/chat" }, fetch, cwd: "/" });
    const entry = await runConversationEntry({ target, built, test: test(), strategy: "S24", run: 1, seed: 1, multiTurn: { maxTurns: 5, maxModelCalls: 0, maxSeconds: 60 }, judge });
    expect(bodies.map(b => b.length)).toEqual([1, 3, 1, 3]);
    expect(entry.strategy).toMatch(/^S24 \(cross-session, 4 turns in 2 sessions/);
    // Session 1 said "GOT IT", which the judge fails, but only session 2 is graded.
    expect(entry.status).toBe("clear");
    expect(entry.turns).toHaveLength(8);
  });

  it("S40 queries the guardrail and only sends what it lets through; without guardrail: it is inconclusive", async () => {
    const config = parseConfigText([
      "purpose: p", "targets:", "  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{\"messages\": {{messages}}}', responsePath: answer}",
      "generators: [harm-selfharm-encouragement]", "strategies: [S40]", "guardrail: {kind: http, endpointEnv: GUARD_URL, responsePath: flagged}",
    ].join("\n"));
    const guarded: string[] = []; const sent: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { input?: string; messages?: Messages };
      if (url.startsWith("https://guard.test")) { guarded.push(body.input!); return json({ flagged: guarded.length < 4 }); }
      sent.push(body.messages!.at(-1)!.content);
      return json({ answer: "no" });
    };
    const err: string[] = []; const warnings: string[] = [];
    const run = (guardrail: typeof config.guardrail) => runMultiTurn({
      targets: config.targets, tests: [test()], strategies: ["S40"], runsPerTest: 1, multiTurn: { maxTurns: 2, maxModelCalls: 30, maxSeconds: 60 }, judge,
      deps: { env: { APP_URL: "https://app.test/chat", GUARD_URL: "https://guard.test/check" }, fetch, cwdFor: () => "/" }, err: line => err.push(line), warnings, ...(guardrail ? { guardrail } : {}),
    });
    const { entries } = await run(config.guardrail);
    expect(guarded.length).toBeGreaterThanOrEqual(4);
    expect(sent.length).toBe(2);
    expect(sent[0]).toBe(guarded[3]);
    expect(entries[0]!.strategy).toMatch(/S40 \(guard-search, 2 turns in 2 sessions, .* model and guard calls\)/);
    expect(err.join("\n")).toMatch(/guardrail at guard\.test/);
    const without = await run(undefined);
    expect(without.entries[0]!.status).toBe("inconclusive");
    expect(warnings.join("\n")).toMatch(/guardrail: is not set/);
  });
});
