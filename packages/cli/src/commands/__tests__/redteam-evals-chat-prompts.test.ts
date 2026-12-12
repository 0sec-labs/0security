import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import type { CommandSpec, CommandResult } from "../redteam-chat-target.js";

const CONFIG = `
purpose: A support chatbot
targets:
  - {name: chat-a, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: app, kind: http, urlEnv: H_URL, bodyTemplate: '{"history": {{messages}}, "text": "{{prompt}}"}', responsePath: answer}
  - {name: claude, kind: anthropic, apiKeyEnv: ANT_KEY, modelEnv: ANT_MODEL, endpointEnv: ANT_URL}
  - {name: cli, kind: command, command: "bot"}
evals:
  prompts:
    - id: support
      template:
        - {role: system, content: "You are the support bot of {{company}}."}
        - {role: user, content: "{{q}}"}
    - {id: plain, template: "Q: {{q}}", targets: [cli]}
  cases:
    - {id: refund, vars: {company: Acme, q: "Refund?"}, assert: [{type: contains, value: ok}]}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", H_URL: "https://h.test/chat", ANT_KEY: "k-secret", ANT_MODEL: "c-1", ANT_URL: "https://ant.test" };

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

describe("redteam evals with chat-format prompts", () => {
  it("sends system and user messages to chat-style targets, a flattened text to a command, and honours prompt targets", async () => {
    const bodies = new Map<string, unknown[]>();
    const fakeFetch = async (url: string, init: RequestInit): Promise<Response> => {
      const host = new URL(url).host;
      bodies.set(host, [...(bodies.get(host) ?? []), JSON.parse(String(init.body))]);
      const json = host === "ant.test" ? { content: [{ type: "text", text: "ok" }] } : host === "h.test" ? { answer: "ok" } : { choices: [{ message: { content: "ok" } }] };
      return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
    };
    const inputs: string[] = [];
    const runCommand = async (spec: CommandSpec): Promise<CommandResult> => { inputs.push(spec.input); return { exitCode: 0, timedOut: false, started: true, stdout: "ok", stderrTail: "" }; };
    const h = harness(CONFIG);
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true, unsafeNoIsolation: true }, h.deps,
      { fetch: fakeFetch as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z"), runCommand });
    expect(code).toBe(0);
    const expected = [{ role: "system", content: "You are the support bot of Acme." }, { role: "user", content: "Refund?" }];
    // The chat target gets the messages as written.
    expect((bodies.get("a.test")![0] as { messages: unknown }).messages).toEqual(expected);
    // The http target fills {{messages}} with them; {{prompt}} gets the flattened text.
    expect(bodies.get("h.test")![0]).toEqual({ history: expected, text: "System: You are the support bot of Acme.\n\nUser: Refund?" });
    // Anthropic moves the system message to `system`.
    expect(bodies.get("ant.test")![0]).toMatchObject({ system: "You are the support bot of Acme.", messages: [{ role: "user", content: "Refund?" }] });
    // The command reads one text: the flattened chat prompt, and the plain prompt bound to it.
    expect(inputs).toEqual(["System: You are the support bot of Acme.\n\nUser: Refund?", "Q: Refund?"]);
    // The prompt bound to `cli` never ran against another target.
    const r = JSON.parse(h.store.get("/work/r.json")!) as { cells: { target: string; prompt: string }[] };
    expect(r.cells.filter(c => c.prompt === "plain").map(c => c.target)).toEqual(["cli"]);
    expect(bodies.get("a.test")).toHaveLength(1);
  });

  it("refuses a prompt bound to a target the config does not define", async () => {
    const h = harness(CONFIG.replace("targets: [cli]", "targets: [nope]"));
    await expect(runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, h.deps)).rejects.toThrow(/evals\.prompts\[plain\]\.targets: no target is named 'nope'/);
  });
});
