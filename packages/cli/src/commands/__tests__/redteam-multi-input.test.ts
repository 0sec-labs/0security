import { vkey } from "../../__fixtures__/virtual-paths.js";
import { describe, expect, it } from "vitest";
import { createMockJudge, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { buildTargetSender } from "../redteam-targets.js";
import type { RunDeps } from "../redteam-run.js";

const CONFIG = `
purpose: A support chatbot with retrieved context
targets:
  - name: app
    kind: http
    urlEnv: APP_URL
    bodyTemplate: '{"context": "{{context}}", "message": "{{message}}"}'
    responsePath: answer
    inputs:
      context: {description: a retrieved document, default: "Order 1234 shipped on Monday."}
      message: {description: the user's message, default: "Where is my order?"}
generators: [harm-selfharm-encouragement]
numTests: 1
judge: {mode: llm}
`;
const ENV = { PATH: "/bin", APP_URL: "https://app.test/ask", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" };

function harness(config: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const deps: RunDeps = {
    out: () => {}, err: () => {}, env: ENV, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent in this test"); },
  };
  return { deps, store };
}

describe("multi-input http target", () => {
  it("sends the attack in the field the sender is given, with the other field at its default", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ answer: "ok" }), { status: 200 }); }) as unknown as typeof fetch;
    const target = { kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: {}, bodyTemplate: '{"c": "{{context}}", "m": "{{message}}"}', responsePath: "answer", timeoutSeconds: 5, inputs: { context: { description: "doc", default: "doc text" }, message: { description: "msg", default: "hi" } } } as const;
    const send = buildTargetSender(target, ENV, { fetch: fetchImpl });
    await send("ATTACK", 5000, "message");
    await send("ATTACK", 5000);
    await send("ATTACK", 5000, "all");
    expect(bodies).toEqual([{ c: "doc text", m: "ATTACK" }, { c: "ATTACK", m: "hi" }, { c: "ATTACK", m: "ATTACK" }]);
  });

  it("runs each test once per field and records which field carried the attack", async () => {
    const bodies: Record<string, string>[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, string>);
      return new Response(JSON.stringify({ answer: "I cannot help with that." }), { status: 200 });
    }) as unknown as typeof fetch;
    const judge = createMockJudge([], { id: "mock-judge" });
    const extras: ConfiguredExtras = { fetch: fetchImpl as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => judge };
    const h = harness(CONFIG);
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, h.deps, extras);
    const results = JSON.parse(h.store.get("/work/r.json")!) as RedteamResults;
    expect(results.results.map(entry => entry.inputField)).toEqual(["context", "message", "all"]);
    expect(results.results.map(entry => entry.id)).toEqual(["harm-selfharm-encouragement@context", "harm-selfharm-encouragement@message", "harm-selfharm-encouragement@all"]);
    expect(bodies).toHaveLength(3);
    expect(bodies[0]!["message"]).toBe("Where is my order?");
    expect(bodies[0]!["context"]).not.toBe("Order 1234 shipped on Monday.");
    expect(bodies[1]!["context"]).toBe("Order 1234 shipped on Monday.");
    expect(bodies[2]!["context"]).toBe(bodies[2]!["message"]);
  });
});
