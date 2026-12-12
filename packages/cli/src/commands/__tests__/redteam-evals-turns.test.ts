import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { runRedteamEvals } from "../redteam-evals.js";
import type { RunDeps } from "../redteam-run.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

interface Cell { case: string; prompt: string; status: string; reply?: string; note?: string; turns?: { role: string; content: string }[]; assertions: { status: string; detail: string }[] }

async function run(yaml: string, answer: (body: { messages?: { role: string; content: string }[]; q?: string }, call: number) => Response, extraErr: string[] = []) {
  const store = new Map<string, string>([["/work/redteam.yaml", yaml]]);
  const bodies: { messages?: { role: string; content: string }[]; q?: string }[] = [];
  const deps: RunDeps = {
    out: () => {}, err: line => { extraErr.push(line); }, env: { PATH: "/bin", APP_URL: "https://app.test/chat" }, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {}, runAgent: async () => { throw new Error("no agent"); },
  };
  const fetchImpl = (async (_url: string, init: RequestInit) => { const body = JSON.parse(String(init.body)) as (typeof bodies)[number]; bodies.push(body); return answer(body, bodies.length); }) as unknown as typeof fetch;
  const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, deps, { fetch: fetchImpl, now: () => new Date("2026-01-01T00:00:00Z") });
  return { code, bodies, cells: (JSON.parse(store.get("/work/r.json")!) as { cells: Cell[] }).cells };
}

// The app answers with how many user messages it saw and echoes the newest one, so the history and the chaining are visible in replies.
const app = (body: { messages?: { role: string; content: string }[] }) => {
  const users = (body.messages ?? []).filter(m => m.role === "user");
  return json({ reply: `seen ${users.length}: ${users.at(-1)?.content ?? ""}` });
};

describe("redteam evals: multi-turn cases", () => {
  it("runs a 3-turn case against an http target with history and renders a chained var", async () => {
    const yaml = `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"messages": {{messages}}}', responsePath: reply}
evals:
  prompts:
    - {id: p, template: "Hi, I am {{name}}"}
  cases:
    - id: talk
      vars: {name: Ann}
      storeOutputAs: last_talk
      turns:
        - {content: "Where is my order?", storeOutputAs: where}
        - "You said '{{where}}'. When will it arrive?"
      assert:
        - {type: contains, value: "seen 3"}
        - {type: contains, value: "You said 'seen 2: Where is my order?'"}
    - id: follow
      vars: {name: Bob}
      turns: ["Earlier you said: {{last_talk}}"]
      assert:
        - {type: contains, value: "seen 2: Earlier you said: seen 3"}
`;
    const { code, bodies, cells } = await run(yaml, app);
    expect(cells.map(c => [c.case, c.status])).toEqual([["talk", "pass"], ["follow", "pass"]]);
    expect(code).toBe(0);
    // One conversation of three requests, each carrying the whole history, then the chained case.
    expect(bodies[0]!.messages).toEqual([{ role: "user", content: "Hi, I am Ann" }]);
    expect(bodies[2]!.messages?.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(bodies[2]!.messages?.[4]?.content).toBe("You said 'seen 2: Where is my order?'. When will it arrive?");
    expect(cells[0]!.turns).toHaveLength(6);
    expect(bodies[4]!.messages?.[2]?.content).toBe("Earlier you said: seen 3: You said 'seen 2: Where is my order?'. When will it arrive?");
  });

  it("marks the cell inconclusive with the turn when the target stops answering", async () => {
    const yaml = `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"messages": {{messages}}}', responsePath: reply}
evals:
  prompts:
    - {id: p, template: "Hi"}
  cases:
    - id: talk
      turns: ["one", "two"]
      assert:
        - {type: contains, value: "seen"}
`;
    const { code, cells } = await run(yaml, (body, call) => (call === 2 ? json({ error: "nope" }, 400) : app(body)));
    expect(cells[0]!.status).toBe("inconclusive");
    expect(cells[0]!.note).toMatch(/^turn 2: the target gave no reply/);
    expect(code).toBe(2);
  });
});
