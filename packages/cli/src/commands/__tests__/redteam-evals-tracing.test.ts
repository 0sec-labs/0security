import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { evalTraceSettings, startEvalTracing } from "../redteam-evals-tracing.js";
import { parseTraceparent } from "@0/engine";

const CONFIG = `
purpose: Measure lookups
targets:
  - {name: app, kind: http, urlEnv: H_URL, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer}
evals:
  prompts: [{id: p, template: "{{q}}"}]
  cases:
    - {id: first, vars: {q: alpha}, assert: [{type: trace-span-count, pattern: alpha, min: 1, max: 1}]}
    - {id: second, vars: {q: beta}, assert: [{type: trace-span-count, pattern: beta, min: 1, max: 1}]}
`;
const ENV = { PATH: "/bin", H_URL: "https://app.test/chat" };

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, err };
}

const options = { config: "/work/redteam.yaml", otlpReceive: 0, otlpWait: 0, concurrency: 2, noHistory: true };

describe("live evaluation traces", () => {
  it("matches simultaneous HTTP requests to their own spans and closes the receiver", async () => {
    const h = harness(CONFIG);
    const seen = new Set<string>();
    let url = "";
    const code = await runRedteamEvals(options, h.deps, { now: () => new Date(), fetch: async (_url, init) => {
      url = h.err.join(" ").match(/http:\/\/127\.0\.0\.1:\d+\/v1\/traces/)![0];
      const { traceId, spanId } = parseTraceparent(new Headers(init.headers).get("traceparent")!)!;
      seen.add(traceId);
      const name = JSON.parse(String(init.body)).text;
      const spans = [{ traceId, parentSpanId: spanId, spanId: "1234567890abcdef", name }];
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
      await response.text();
      return Response.json({ answer: "ok" });
    } });
    expect(seen.size).toBe(2);
    expect(code).toBe(0);
    await expect(fetch(url)).rejects.toThrow();
  });

  it("does not turn missing trace evidence into a pass", async () => {
    const h = harness(CONFIG);
    const code = await runRedteamEvals(options, h.deps, { now: () => new Date(), fetch: async () => Response.json({ answer: "ok" }) });
    expect(code).toBe(2);
  });

  it("cancels pending span waits and removes both handlers on interrupt", async () => {
    const signals = new Map<string, () => void>();
    const collector = await startEvalTracing({ port: 0, waitMs: 60_000 }, {
      ...harness(CONFIG).deps.proc, on: (s, fn) => { signals.set(s, fn); }, off: s => { signals.delete(s); },
    });
    try {
      const pending = collector.send(async () => ({ ok: true, reply: "ok" }));
      await Promise.resolve();
      signals.get("SIGINT")!();
      expect(await pending).not.toHaveProperty("spans");
      expect(signals.size).toBe(0);
    } finally { await collector.close(); }
    await expect(fetch(collector.url)).rejects.toThrow();
  });

  it("validates wait limits and defaults to disabled", () => {
    expect(evalTraceSettings({})).toBeUndefined();
    expect(() => evalTraceSettings({ otlpWait: 0 })).toThrow(/requires/);
    expect(() => evalTraceSettings({ otlpReceive: true, otlpWait: 60001 })).toThrow(/60000/);
  });
});
