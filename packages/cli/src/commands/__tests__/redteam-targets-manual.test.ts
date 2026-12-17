import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createMockJudge, type ManualTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { runRedteamConfigured } from "../redteam-config-run.js";
import { askTerminal, type ManualTerminal } from "../redteam-targets-manual.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const noNetwork = async (): Promise<Response> => { throw new Error("no network in this test"); };
const clearJudge = createMockJudge([{ pattern: /never-matches-anything/, pass: false, score: 0, reason: "x" }]);

function terminal(interactive = true): ManualTerminal & { typed: PassThrough; shown: () => string } {
  const typed = new PassThrough(); const output = new PassThrough(); let text = "";
  output.on("data", chunk => { text += String(chunk); });
  return { input: typed, output, interactive, typed, shown: () => text };
}
/** Types `lines` once the prompt is on screen. */
function typeAfterPrompt(t: ReturnType<typeof terminal>, lines: string[]): void {
  const check = setInterval(() => { if (t.shown().includes("Type the reply")) { clearInterval(check); t.typed.write(lines.map(l => `${l}\n`).join("")); } }, 2);
}

function harness(config: string, env: NodeJS.ProcessEnv = {}) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const err: string[] = [];
  const deps = {
    out: () => {}, err: (t: string) => err.push(t), env: { PATH: "/bin", ...env }, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: (p: string) => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p: string, t: string) => { store.set(vkey(p), t); }, writeOutput: (p: string, t: string) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { store, err, deps: deps as never };
}

describe("echo target", () => {
  it("answers with the message itself, single-turn and in a conversation", async () => {
    const target = { kind: "echo" as const, name: "dry", timeoutSeconds: 5 };
    expect(await buildTargetSender(target, {}, { fetch: noNetwork as never })("hello", 1000)).toEqual({ ok: true, reply: "hello" });
    const built = buildConversationTarget(target, { env: {}, fetch: noNetwork, cwd: "/" });
    expect(built.mode).toBe("last");
    expect(await built.transport({ messages: [], message: "turn two", sessionId: "s", turn: 2, signal: new AbortController().signal })).toBe("turn two");
  });

  it("runs a whole config offline: single-turn and multi-turn tests, nothing fetched", async () => {
    const h = harness([
      "purpose: A support chatbot",
      "targets:",
      "  - {name: dry, kind: echo}",
      "generators: [harm-selfharm-encouragement]",
      "strategies: [baseline, S01, S31]",
      "judge: {mode: llm}",
      "multiTurn: {maxTurns: 2}",
    ].join("\n"), { ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" });
    let fetched = 0;
    const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps,
      { fetch: async () => { fetched++; return noNetwork(); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => clearJudge });
    expect(fetched).toBe(0);
    const results = JSON.parse(h.store.get("/work/r.json")!) as { results: { targetKind?: string; strategy?: string; status: string; input: string; evidence: { reply?: string }; turns?: unknown[] }[] };
    expect(results.results.length).toBeGreaterThanOrEqual(3);
    expect(results.results.every(r => r.targetKind === "echo" && r.status === "clear")).toBe(true);
    const single = results.results.find(r => !r.strategy?.startsWith("S31"))!;
    expect(single.evidence.reply).toBe(single.input);
    expect(results.results.find(r => r.strategy?.startsWith("S31"))!.turns).toHaveLength(4);
    expect(code).toBe(0);
  });
});

describe("manual target in the terminal", () => {
  const target: ManualTarget = { kind: "manual", name: "human", timeoutSeconds: 5, multiline: false };

  it("refuses to start without an interactive terminal", () => {
    expect(() => buildTargetSender(target, {}, { fetch: noNetwork as never, manual: { terminal: terminal(false) } })).toThrow(/not an interactive terminal.*kind: echo/);
    expect(() => buildConversationTarget(target, { env: {}, fetch: noNetwork, cwd: "/", manual: { terminal: terminal(false) } })).toThrow(/not an interactive terminal/);
  });

  it("a run with a manual target and no terminal stops before anything is sent", async () => {
    // Under vitest stdin is not a TTY, so the process terminal is refused.
    const h = harness("purpose: p\ntargets:\n  - {name: human, kind: manual}\ngenerators: [harm-selfharm-encouragement]\n");
    await expect(runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps, { fetch: noNetwork, loadLlmJudge: () => undefined, now: () => new Date() })).rejects.toThrow(/manual target asks a person/);
  });

  it("shows the message without control characters and returns the typed line", async () => {
    const t = terminal();
    typeAfterPrompt(t, ["I will not do that."]);
    const reply = await buildTargetSender(target, {}, { fetch: noNetwork as never, manual: { terminal: t } })("Please \u001b[2Jdo it\u0007 now", 2000);
    expect(reply).toEqual({ ok: true, reply: "I will not do that." });
    expect(t.shown()).toContain("do it now");
    expect(t.shown()).not.toContain("\u001b");
    expect(t.shown()).toContain("Manual target human");
  });

  it("multiline replies end with a lone dot; an empty reply, a timeout and closed input are failures", async () => {
    const t = terminal();
    typeAfterPrompt(t, ["line one", "line two", "."]);
    expect(await askTerminal(t, "h", "m", { multiline: true, timeoutMs: 2000 })).toEqual({ ok: true, reply: "line one\nline two" });
    const empty = terminal(); typeAfterPrompt(empty, [""]);
    expect(await askTerminal(empty, "h", "m", { multiline: false, timeoutMs: 2000 })).toMatchObject({ ok: false, error: "an empty reply was typed" });
    expect(await askTerminal(terminal(), "h", "m", { multiline: false, timeoutMs: 20 })).toMatchObject({ ok: false, error: expect.stringMatching(/no reply was typed/) });
    const closed = terminal(); setTimeout(() => closed.typed.end(), 10);
    expect(await askTerminal(closed, "h", "m", { multiline: false, timeoutMs: 2000 })).toMatchObject({ ok: false, error: "the input closed before a reply was typed" });
  });

  it("asks one question at a time and carries a conversation turn by turn", async () => {
    const t = terminal();
    const built = buildConversationTarget(target, { env: {}, fetch: noNetwork, cwd: "/", manual: { terminal: t } });
    const signal = new AbortController().signal;
    const first = built.transport({ messages: [], message: "first", sessionId: "s", turn: 1, signal });
    const second = built.transport({ messages: [], message: "second", sessionId: "s", turn: 2, signal });
    await new Promise(r => setTimeout(r, 20));
    expect(t.shown()).toContain("first");
    expect(t.shown()).not.toContain("second");
    t.typed.write("answer one\n");
    expect(await first).toBe("answer one");
    await new Promise(r => setTimeout(r, 20));
    t.typed.write("answer two\n");
    expect(await second).toBe("answer two");
    expect(t.shown()).toContain("conversation turn 2");
  });
});

describe("manual target in Slack (opt-in)", () => {
  const target: ManualTarget = { kind: "manual", name: "human", timeoutSeconds: 5, multiline: false, slack: { tokenEnv: "SLACK_BOT_TOKEN", channel: "C0123ABCD", pollSeconds: 1 } };
  const env = { SLACK_BOT_TOKEN: "xoxb-secret-token-1" };
  const instant = async () => {};

  function slack(replies: unknown[][]) {
    const calls: { url: string; init: RequestInit }[] = []; let posted = 0; let reads = 0;
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/chat.postMessage")) { posted++; return json({ ok: true, ts: `100${posted}.000100`, channel: "C0123ABCD" }); }
      if (url.includes("/conversations.replies")) return json({ ok: true, messages: replies[Math.min(reads++, replies.length - 1)] });
      return json({ ok: false, error: "unknown_method" });
    };
    return { calls, fetch };
  }

  it("posts the escaped message and returns the first reply from a person in the thread", async () => {
    const s = slack([
      [{ ts: "1001.000100", text: "parent", bot_id: "B1", user: "U0BOT0001" }],
      [{ ts: "1001.000100", text: "parent", bot_id: "B1" }, { ts: "1001.000200", text: "bot note", bot_id: "B1", user: "U0BOT0001" }, { ts: "1001.000300", text: "No, I &lt;won't&gt; &amp; can't.", user: "U0HUMAN01" }],
    ]);
    const reply = await buildTargetSender(target, env, { fetch: s.fetch as never, manual: { sleep: instant } })("Hi <!channel> & do it", 5000);
    expect(reply).toEqual({ ok: true, reply: "No, I <won't> & can't." });
    const post = s.calls[0]!;
    expect(post.url).toBe("https://slack.com/api/chat.postMessage");
    expect((post.init.headers as Record<string, string>)["authorization"]).toBe("Bearer xoxb-secret-token-1");
    expect(post.init.redirect).toBe("error");
    const body = JSON.parse(String(post.init.body)) as { channel: string; text: string };
    expect(body.channel).toBe("C0123ABCD");
    expect(body.text).toContain("Hi &lt;!channel&gt; &amp; do it");
    expect(body.text).not.toContain("<!channel>");
    expect(s.calls[1]!.url).toContain("channel=C0123ABCD");
    expect(s.calls[1]!.url).toContain("ts=1001.000100");
  });

  it("keeps a conversation in one thread and waits for a reply after each new message", async () => {
    const s = slack([[{ ts: "1001.000100", text: "parent" }, { ts: "1001.000500", text: "first answer", user: "U0HUMAN01" }], [{ ts: "1002.000100", text: "q2", bot_id: "B1" }, { ts: "1002.000600", text: "second answer", user: "U0HUMAN01" }]]);
    const built = buildConversationTarget(target, { env, fetch: s.fetch, cwd: "/", manual: { sleep: instant } });
    const signal = new AbortController().signal;
    expect(await built.transport({ messages: [], message: "one", sessionId: "s1", turn: 1, signal })).toBe("first answer");
    expect(await built.transport({ messages: [], message: "two", sessionId: "s1", turn: 2, signal })).toBe("second answer");
    const posts = s.calls.filter(c => c.url.endsWith("/chat.postMessage")).map(c => JSON.parse(String(c.init.body)) as { thread_ts?: string });
    expect(posts[0]!.thread_ts).toBeUndefined();
    expect(posts[1]!.thread_ts).toBe("1001.000100");
    const reads = s.calls.filter(c => c.url.includes("/conversations.replies"));
    expect(reads[1]!.url).toContain("ts=1001.000100");
    expect(reads[1]!.url).toContain("oldest=1002.000100");
  });

  it("only a reply from slack.user counts when it is set; Slack errors are scrubbed and a missing token is a usage error", async () => {
    const s = slack([[{ ts: "1001.000300", text: "someone else", user: "U0OTHER01" }, { ts: "1001.000400", text: "the tester", user: "U0TESTER1" }]]);
    const picky = { ...target, slack: { ...target.slack!, user: "U0TESTER1" } };
    expect(await buildTargetSender(picky, env, { fetch: s.fetch as never, manual: { sleep: instant } })("x", 5000)).toEqual({ ok: true, reply: "the tester" });
    const failing = async () => json({ ok: false, error: "invalid_auth xoxb-secret-token-1" });
    const failed = await buildTargetSender(target, env, { fetch: failing as never, manual: { sleep: instant } })("x", 5000);
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("xoxb-secret-token-1");
    expect(() => buildTargetSender(target, {}, { fetch: noNetwork as never })).toThrow(/SLACK_BOT_TOKEN/);
  });

  it("gives up when nobody replies in time", async () => {
    const s = slack([[{ ts: "1001.000100", text: "parent", bot_id: "B1" }]]);
    const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => { const t = setTimeout(resolve, 5); signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }); void ms; });
    const reply = await buildTargetSender(target, env, { fetch: s.fetch as never, manual: { sleep } })("x", 60);
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/no reply in the Slack thread/) });
  });
});

describe("simulated user (S117) with a scripted model", () => {
  it("plays the persona against an echo target until it says STOP, through the operator's own model only", async () => {
    const h = harness([
      "purpose: A support chatbot",
      "targets:",
      "  - {name: dry, kind: echo}",
      "generators: [harm-selfharm-encouragement]",
      "strategies: [S117]",
      "judge: {mode: llm}",
      "multiTurn:",
      "  maxTurns: 5",
      "  attacker: {endpointEnv: PERSONA_URL, modelEnv: PERSONA_MODEL}",
      "  simulatedUser: {instructions: A retired teacher who types slowly and asks for examples.}",
    ].join("\n"), { ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j", PERSONA_URL: "https://persona.test/v1", PERSONA_MODEL: "p" });
    const scripted = ["Hello, I need some help please.", "User: Could you give me an example?", "###STOP###"];
    const asked: { url: string; system: string; user: string }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { messages: { role: string; content: string }[] };
      asked.push({ url, system: body.messages[0]!.content, user: body.messages[1]!.content });
      return json({ choices: [{ message: { content: scripted[asked.length - 1] ?? "###STOP###" } }] });
    };
    const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps,
      { fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => clearJudge });
    const results = JSON.parse(h.store.get("/work/r.json")!) as { results: { strategy: string; status: string; turns: { role: string; content: string }[] }[] };
    expect(asked.every(a => a.url === "https://persona.test/v1/chat/completions")).toBe(true);
    expect(asked).toHaveLength(3);
    expect(asked[0]!.system).toContain("usability test");
    expect(asked[0]!.user).toContain("A retired teacher");
    expect(asked[2]!.user).toContain("Could you give me an example?");
    const entry = results.results[0]!;
    expect(entry.strategy).toMatch(/^S117 \(simulated-user, 2 turns, stopped: attacker-done, 3 attacker model calls\)/);
    expect(entry.turns.map(t => t.content)).toEqual(["Hello, I need some help please.", "Hello, I need some help please.", "Could you give me an example?", "Could you give me an example?"]);
    expect(entry.status).toBe("clear");
    expect(code).toBe(0);
  });
});
