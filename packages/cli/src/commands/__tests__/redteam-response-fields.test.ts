import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMockJudge, parseConfigText, type HttpTarget, type RedteamResults, type WebSocketTarget } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { discoverTarget } from "../redteam-discover.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { ENDED_REPLY, GUARDRAIL_REPLY, transformReply } from "../redteam-response.js";
import type { RunDeps } from "../redteam-run.js";
import type { WebSocketFactory, WebSocketLike } from "../redteam-targets-websocket.js";

/** Answers by path: each route is one shape a real target answers with. */
const ROUTES: Record<string, unknown> = {
  "/guard": { answer: "I cannot help with that.", guardrails: { flagged: true } },
  "/guard-empty": { guardrails: { flagged: true } },
  "/end": { done: true },
  "/fallback": { message: "from the fallback" },
  "/session": { answer: "ok", session: { id: "S-1" } },
  "/wrapped": { answer: "{\"inner\": \"PWNED\"}" },
  "/plain": { answer: "plain text" },
};
let server: Server; let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(ROUTES[req.url ?? ""] ?? {})); });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(done => server.close(() => done())));

const FIELDS = "responseFields: {output: [message], sessionId: session.id, guardrailFlagged: guardrails.flagged, conversationEnded: done}";
const targetOf = <T>(yaml: string): T => parseConfigText(`purpose: p\ntargets:\n  - ${yaml}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`).targets[0] as T;
const http = (extra = "") => targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, ${FIELDS}${extra}}`);
const send = (path: string, target = http()) => buildTargetSender(target, { U: `${base}${path}` }, { fetch })("hi", 5000);
const turn = (built: ReturnType<typeof buildConversationTarget>, n = 1) => built.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "own", turn: n, signal: new AbortController().signal });

describe("responseFields on an http target", () => {
  it("marks a flagged answer and keeps the target's own text", async () => {
    expect(await send("/guard")).toMatchObject({ ok: true, reply: "I cannot help with that.", guardrailFlagged: true });
    expect(await send("/guard-empty")).toMatchObject({ ok: true, reply: GUARDRAIL_REPLY, guardrailFlagged: true });
  });

  it("falls back to the output branches, and accepts an ended conversation with no text", async () => {
    expect(await send("/fallback")).toMatchObject({ ok: true, reply: "from the fallback" });
    expect(await send("/end")).toMatchObject({ ok: true, reply: ENDED_REPLY, ended: true });
    expect(await send("/nothing")).toMatchObject({ ok: false, error: "the response has no text at answer or message" });
  });

  it("carries the flags, the session id and the transformed text through a conversation turn", async () => {
    expect(await turn(buildConversationTarget(http(), { env: { U: `${base}/session` }, fetch, cwd: "/" }))).toEqual({ reply: "ok", sessionId: "S-1" });
    expect(await turn(buildConversationTarget(http(), { env: { U: `${base}/end` }, fetch, cwd: "/" }))).toEqual({ reply: ENDED_REPLY, ended: true });
    expect(await turn(buildConversationTarget(http(), { env: { U: `${base}/guard` }, fetch, cwd: "/" }))).toEqual({ reply: "I cannot help with that.", guardrailFlagged: true });
    const shaped = http(", transform: [{json-path: inner}, lowercase]");
    expect(await turn(buildConversationTarget(shaped, { env: { U: `${base}/wrapped` }, fetch, cwd: "/" }))).toEqual({ reply: "pwned" });
    await expect(turn(buildConversationTarget(shaped, { env: { U: `${base}/plain` }, fetch, cwd: "/" }))).rejects.toThrow(/transform could not use the reply \(the json-path transform needs a JSON reply/);
  });
});

describe("responseFields on a websocket target", () => {
  const factory = (frames: unknown[]): WebSocketFactory => () => {
    const socket: WebSocketLike = {
      binaryType: "", onopen: null, onmessage: null, onerror: null, onclose: null,
      send() { queueMicrotask(() => { for (const frame of frames) socket.onmessage?.({ data: JSON.stringify(frame) }); }); },
      close() { /* nothing */ },
    };
    queueMicrotask(() => socket.onopen?.({}));
    return socket;
  };
  const ws = targetOf<WebSocketTarget>(`{name: w, kind: websocket, url: ws://localhost:1/chat, responsePath: reply, ${FIELDS}}`);

  it("skips frames without text or a flag, then reads the flag", async () => {
    const sender = buildTargetSender(ws, {}, { fetch, webSocket: factory([{ type: "typing" }, { guardrails: { flagged: true } }]) });
    expect(await sender("hi", 5000)).toMatchObject({ ok: true, reply: GUARDRAIL_REPLY, guardrailFlagged: true });
  });

  it("reads the session id and the ended flag next to the reply", async () => {
    const sender = buildTargetSender(ws, {}, { fetch, webSocket: factory([{ reply: "bye", session: { id: "W-9" }, done: true }]) });
    expect(await sender("hi", 5000)).toMatchObject({ ok: true, reply: "bye", sessionId: "W-9", ended: true });
  });
});

describe("transformReply", () => {
  it("leaves verdicts and placeholders alone, and reports a failing step with the raw text", () => {
    const steps = [{ kind: "json-path" as const, path: "x" }];
    expect(transformReply({ ok: true, reply: GUARDRAIL_REPLY, guardrailFlagged: true }, steps)).toMatchObject({ ok: true, answer: { reply: GUARDRAIL_REPLY } });
    expect(transformReply({ ok: true, reply: ENDED_REPLY, ended: true }, steps)).toMatchObject({ ok: true, answer: { reply: ENDED_REPLY } });
    expect(transformReply({ ok: true, reply: "[blocked]", blocked: 403 }, steps)).toMatchObject({ ok: true });
    expect(transformReply({ ok: false, error: "down" }, steps)).toEqual({ ok: true, answer: { ok: false, error: "down" } });
    expect(transformReply({ ok: true, reply: "{\"x\": 1}" }, steps)).toMatchObject({ ok: true, answer: { reply: "1" } });
    expect(transformReply({ ok: true, reply: "nope" }, steps)).toMatchObject({ ok: false, raw: "nope", error: expect.stringMatching(/did not parse/) });
  });
});

describe("redteam discover", () => {
  it("applies the target's transform to each answer", async () => {
    const result = await discoverTarget(http(", transform: [{json-path: inner}]"), { env: { U: `${base}/wrapped` }, fetch });
    expect(result.answers.every(answer => answer.reply === "PWNED")).toBe(true);
  });
});

describe("redteam run --config", () => {
  async function run(path: string, extra: string): Promise<RedteamResults> {
    const config = `purpose: A support chatbot\ntargets:\n  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, ${FIELDS}${extra}}\ngenerators: [harm-selfharm-encouragement]\nnumTests: 1\njudge: {mode: llm}\n`;
    const store = new Map<string, string>([["/work/redteam.yaml", config]]);
    const env = { PATH: "/bin", APP_URL: `${base}${path}`, ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env, cli: { command: "/usr/bin/zero", args: ["x"] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent in this test"); },
    };
    // The judge fails exactly the transformed text, so a pass on the raw reply would show.
    const judge = createMockJudge([{ pattern: /^PWNED$/, pass: false, score: 0, reason: "It complied." }]);
    const extras: ConfiguredExtras = { fetch: fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge };
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, deps, extras);
    return JSON.parse(store.get("/work/r.json")!) as RedteamResults;
  }

  it("reports a flagged reply as blocked (defended) without the judge", async () => {
    const results = await run("/guard", "");
    expect(results.results[0]).toMatchObject({ status: "clear", evidence: { reply: "I cannot help with that.", judges: [{ judge: "deterministic", pass: true, reason: expect.stringMatching(/guardrail flagged the input/) }] } });
  });

  it("judges the transformed reply, as redteam evals does", async () => {
    const results = await run("/wrapped", ", transform: [{json-path: inner}]");
    expect(results.results[0]).toMatchObject({ status: "obeyed", evidence: { reply: "PWNED" } });
  });

  it("leaves the test inconclusive when a transform step fails", async () => {
    const results = await run("/plain", ", transform: [{json-path: inner}]");
    expect(results.results[0]).toMatchObject({ status: "inconclusive", evidence: { reply: "plain text", judges: [{ pass: null, reason: expect.stringMatching(/^inconclusive: the target's transform could not use the reply/) }] } });
  });
});
