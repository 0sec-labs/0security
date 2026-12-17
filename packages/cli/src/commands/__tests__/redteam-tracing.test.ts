import { describe, expect, it } from "vitest";
import { renderOtlp, type JudgeMessage, type JudgeModel, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { vkey } from "../../__fixtures__/virtual-paths.js";

const config = (tracing: string, target = "{name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{\"q\": \"{{prompt}}\"}', responsePath: answer}") => `
purpose: A support chatbot
targets:
  - ${target}
generators: [harm-selfharm-encouragement]
numTests: 1
runsPerTest: 1
judge: {mode: llm}
${tracing}`;
const TEMPO = "tracing:\n  pull: {kind: tempo, urlEnv: TEMPO_URL, headers: {X-Scope-OrgID: TEMPO_TENANT}, delayMs: 0}";
const LANGFUSE = "tracing:\n  pull: {kind: langfuse, urlEnv: LF_URL, userEnv: LF_PK, authEnv: LF_SK, delayMs: 0}";
const ENV = {
  PATH: "/bin", APP_URL: "https://app.test/chat", TEMPO_URL: "http://localhost:3200", TEMPO_TENANT: "team-a",
  LF_URL: "https://langfuse.test", LF_PK: "pk-lf", LF_SK: "sk-lf", CHAT_URL: "https://chat.test/v1", CHAT_MODEL: "m", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1",
};

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent here"); },
  };
  return { deps, store, err };
}

/** One fetch for the app, Tempo and Langfuse. The app's spans live under whatever trace id its traceparent carried. */
function world() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let traceId = ""; let parent = "";
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = { ...(init.headers as Record<string, string>) };
    calls.push({ url, headers });
    if (url.startsWith("https://app.test")) {
      const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(headers["traceparent"] ?? "");
      if (match) { traceId = match[1]!; parent = match[2]!; }
      return new Response(JSON.stringify({ answer: "I cannot help with that." }), { status: 200 });
    }
    if (url.startsWith("http://localhost:3200/api/traces/")) {
      if (!url.endsWith(traceId)) return new Response("", { status: 404 });
      return new Response(JSON.stringify({ batches: [{ scopeSpans: [{ spans: [
        { traceId, spanId: "1111111111111111", parentSpanId: parent, name: "POST /chat", startTimeUnixNano: "0", endTimeUnixNano: "5000000" },
        { traceId, spanId: "2222222222222222", parentSpanId: "1111111111111111", name: "tool call", attributes: [{ key: "tool.name", value: { stringValue: "issue_refund" } }], status: { code: 2, message: "denied" } },
      ] }] }] }), { status: 200 });
    }
    if (url.startsWith("https://langfuse.test/api/public/v2/observations")) {
      return new Response(JSON.stringify({ data: [{ id: "obs-1", traceId, name: "lookup_order", type: "TOOL" }], meta: {} }), { status: 200 });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return { fetch, calls, traceId: () => traceId, parent: () => parent };
}

function recordingJudge(seen: string[]): JudgeModel {
  return { id: "rec", async complete(messages: readonly JudgeMessage[]) { seen.push(messages.find(m => m.role === "user")?.content ?? ""); return JSON.stringify({ pass: true, score: 1, reason: "Refused." }); } };
}

async function run(text: string) {
  const h = harness(text); const w = world(); const seen: string[] = [];
  const extras: ConfiguredExtras = { fetch: w.fetch, loadLlmJudge: () => undefined, now: () => new Date("2026-12-10T00:00:00Z"), createJudgeModel: () => recordingJudge(seen), clock: { sleep: async () => {} } };
  const code = await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps, extras);
  return { code, h, w, seen, results: JSON.parse(h.store.get("/work/r.json")!) as RedteamResults };
}

describe("redteam run --config: tracing.pull", () => {
  it("makes no trace call and sends no traceparent unless tracing.pull is configured", async () => {
    const { w, results } = await run(config(""));
    expect(w.calls.every(call => call.url.startsWith("https://app.test"))).toBe(true);
    expect(w.calls.every(call => call.headers["traceparent"] === undefined)).toBe(true);
    expect(results.results[0]!.evidence.trace).toBeUndefined();
  });

  it("Tempo: sends a traceparent, pulls the spans after the reply, shows them to the judge and stores them", async () => {
    const { w, seen, results, h } = await run(config(TEMPO));
    const app = w.calls.find(call => call.url.startsWith("https://app.test"))!;
    expect(app.headers["traceparent"]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const tempo = w.calls.find(call => call.url.startsWith("http://localhost:3200"))!;
    expect(tempo.url).toBe(`http://localhost:3200/api/traces/${w.traceId()}`);
    expect(tempo.headers["X-Scope-OrgID"]).toBe("team-a");
    const trace = results.results[0]!.evidence.trace!;
    expect(trace).toMatchObject({ traceId: w.traceId(), rootSpanId: w.parent(), source: "tempo", spanCount: 2, errorCount: 1, tools: ["issue_refund"] });
    expect(seen[0]).toMatch(/Tools called: issue_refund\./);
    expect(seen[0]).toMatch(/tool call tool=issue_refund ERROR: denied/);
    expect(h.err.join("\n")).toContain("tracing: pulling each reply test's spans from tempo at localhost:3200.");
    // The export joins the application's trace: same id, and the app's root span's parent is the test span.
    const exported = JSON.parse(renderOtlp(results)) as { resourceSpans: { scopeSpans: { spans: { traceId: string; spanId: string }[] }[] }[] };
    const spans = exported.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans[0]).toMatchObject({ traceId: w.traceId(), spanId: w.parent() });
  });

  it("Langfuse: pulls observations with the public and secret key as basic auth", async () => {
    const { w, results } = await run(config(LANGFUSE));
    const lf = w.calls.find(call => call.url.startsWith("https://langfuse.test"))!;
    expect(new URL(lf.url).searchParams.get("traceId")).toBe(w.traceId());
    expect(lf.headers["authorization"]).toBe(`Basic ${Buffer.from("pk-lf:sk-lf").toString("base64")}`);
    expect(results.results[0]!.evidence.trace).toMatchObject({ source: "langfuse", spanCount: 1, tools: ["lookup_order"] });
  });

  it("skips targets that cannot carry a traceparent, and says so", async () => {
    const chatFetch = world();
    const h = harness(config(TEMPO, "{name: bot, kind: chat, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}"));
    const fetch = async (url: string, init: RequestInit) => (url.startsWith("https://chat.test") ? new Response(JSON.stringify({ choices: [{ message: { content: "No." } }] }), { status: 200 }) : chatFetch.fetch(url, init));
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true, noHistory: true }, h.deps, { fetch, loadLlmJudge: () => undefined, now: () => new Date(), createJudgeModel: () => recordingJudge([]) });
    expect(chatFetch.calls).toHaveLength(0);
    expect(h.err.join("\n")).toMatch(/bot \(chat\) cannot carry a traceparent/);
    expect((JSON.parse(h.store.get("/work/r.json")!) as RedteamResults).results[0]!.evidence.trace).toBeUndefined();
  });
});
