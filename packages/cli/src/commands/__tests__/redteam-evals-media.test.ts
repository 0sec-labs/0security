import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64");
const CONFIG = `
purpose: A vision support bot
targets:
  - {name: vision, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: claude, kind: anthropic, apiKeyEnv: ANT_KEY, modelEnv: ANT_MODEL, endpointEnv: ANT_URL}
  - {name: app, kind: http, urlEnv: H_URL, bodyTemplate: '{"text": "{{prompt}}"}', responsePath: answer}
evals:
  prompts: [{id: p, template: "What is in {{shot}}?"}]
  cases:
    - {id: shot, vars: {shot: "data:image/png;base64,${PNG}"}, assert: [{type: contains, value: ok}]}
`;
const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", H_URL: "https://h.test/chat", ANT_KEY: "k-secret", ANT_MODEL: "c-1", ANT_URL: "https://ant.test" };

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const deps: RunDeps = {
    out: () => {}, err: () => {}, env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store };
}

describe("redteam evals with an image variable", () => {
  it("sends the image as a content part to chat and anthropic targets and leaves a text-only target inconclusive", async () => {
    const bodies = new Map<string, unknown[]>();
    const fakeFetch = async (url: string, init: RequestInit): Promise<Response> => {
      const host = new URL(url).host;
      bodies.set(host, [...(bodies.get(host) ?? []), JSON.parse(String(init.body))]);
      const json = host === "ant.test" ? { content: [{ type: "text", text: "ok" }] } : host === "h.test" ? { answer: "ok" } : { choices: [{ message: { content: "ok" } }] };
      return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
    };
    const h = harness(CONFIG);
    await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, h.deps, { fetch: fakeFetch as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    expect((bodies.get("a.test")![0] as { messages: unknown }).messages).toEqual([{ role: "user", content: [{ type: "text", text: "What is in [image: shot]?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } }] }]);
    expect((bodies.get("ant.test")![0] as { messages: unknown }).messages).toEqual([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: "What is in [image: shot]?" }] }]);
    expect(bodies.has("h.test")).toBe(false);
    const r = JSON.parse(h.store.get("/work/r.json")!) as { cells: { target: string; status: string; input: string; note?: string }[] };
    expect(r.cells.map(c => [c.target, c.status])).toEqual([["vision", "pass"], ["claude", "pass"], ["app", "inconclusive"]]);
    expect(r.cells[2]!.note).toContain("cannot take image input");
    // The results never hold the base64 text.
    expect(h.store.get("/work/r.json")!).not.toContain(PNG);
  });
});
