import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { parse } from "yaml";
import { parseConfigText } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { registerGenerateAssertionsCommand, runGenerateAssertions } from "../redteam-evals-assertions.js";

const config = (extra = "generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}", defaults = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
${extra}
evals:
${defaults}  prompts:
    - {id: p1, template: "Answer {{question}} as JSON with an answer field"}
  cases:
    - id: refund   # written by hand
      vars: {question: "refund after 30 days?"}
      assert: [{type: contains, value: "30"}]
`;
const ENV = { PATH: "/bin", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

function harness(text: string, env: NodeJS.ProcessEnv = ENV) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = []; const writes: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { writes.push(vkey(p)); store.set(vkey(p), t); }, writeOutput: (p, t) => { writes.push(vkey(p)); store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err, writes };
}
/** A scripted model behind a fake chat endpoint: one reply per request, in order. */
function scriptedFetch(replies: string[]) {
  const requests: { url: string; body: { model: string; messages: { role: string; content: string }[] } }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    const content = replies.shift() ?? "REFUSED";
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, requests };
}
const DRAFTS = JSON.stringify({ assertions: [
  { type: "is-json", schema: { type: "object", required: ["answer"] } },
  { type: "contains", value: "30" },
  { type: "regex", pattern: "(x+)+y" },
  { type: "g-eval", criteria: "The answer is accurate and polite.", why: "quality" },
] });

describe("redteam evals generate-assertions", () => {
  it("prints a diff of evals.defaultTest.assert and writes nothing without -w", async () => {
    const h = harness(config()); const before = h.store.get("/work/redteam.yaml"); const f = scriptedFetch([DRAFTS]);
    expect(await runGenerateAssertions({ config: "/work/redteam.yaml", count: 3 }, h.deps, { fetch: f.fetch })).toBe(0);
    expect(f.requests.map(r => r.url)).toEqual(["https://gen.test/v1/chat/completions"]);
    expect(f.requests[0]!.body.model).toBe("gen-1");
    const user = f.requests[0]!.body.messages[1]!.content;
    expect(user).toContain("Answer {{question}} as JSON");
    expect(user).toContain('{"type":"contains","value":"30"}');
    expect(h.writes).toEqual([]);
    expect(h.store.get("/work/redteam.yaml")).toBe(before);
    const diff = h.out.join("");
    expect(diff).toMatch(/^--- a\/\/work\/redteam\.yaml\n\+\+\+ b\/\/work\/redteam\.yaml\n@@ /);
    expect(diff).toContain("+  defaultTest:");
    expect(diff).toContain("+      - type: g-eval");
    expect(diff).not.toMatch(/^-(?!--)/m);
    expect(h.err.join("\n")).toMatch(/2 check\(s\) drafted by your own model gen-1 at gen\.test \(4 proposed, 2 dropped\)/);
    expect(h.err.join("\n")).toMatch(/Nothing was written/);
  });

  it("writes with -w, keeps comments, and the config loads with the drafted checks on every case", async () => {
    const h = harness(config(undefined, "  defaultTest:\n    assert: [{type: not-contains, value: secret}]   # mine\n"));
    expect(await runGenerateAssertions({ config: "/work/redteam.yaml", write: true }, h.deps, { fetch: scriptedFetch([DRAFTS]).fetch })).toBe(0);
    const text = h.store.get("/work/redteam.yaml")!;
    expect(text).toContain("# written by hand");
    expect((parse(text) as { evals: { defaultTest: { assert: unknown[] } } }).evals.defaultTest.assert).toEqual([
      { type: "not-contains", value: "secret" },
      { type: "is-json", schema: { type: "object", required: ["answer"] } },
      { type: "g-eval", criteria: "The answer is accurate and polite." },
    ]);
    const loaded = parseConfigText(text, { baseDir: "/work" });
    expect(loaded.evals!.cases[0]!.assert.map(a => a.type)).toEqual(["not-contains", "is-json", "g-eval", "contains"]);
  });

  it("prints only the drafted list with --yaml, and honours --kind", async () => {
    const h = harness(config());
    expect(await runGenerateAssertions({ config: "/work/redteam.yaml", yaml: true, kind: "deterministic" }, h.deps, { fetch: scriptedFetch([DRAFTS]).fetch })).toBe(0);
    expect(parse(h.out.join(""))).toEqual([{ type: "is-json", schema: { type: "object", required: ["answer"] } }]);
    expect(h.writes).toEqual([]);
  });

  it("exits 1 when no draft is usable, and reports a refusal", async () => {
    const h = harness(config());
    expect(await runGenerateAssertions({ config: "/work/redteam.yaml" }, h.deps, { fetch: scriptedFetch([JSON.stringify({ assertions: [{ type: "script", file: "x.py" }] })]).fetch })).toBe(1);
    expect(h.out.join("")).toBe("");
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml" }, h.deps, { fetch: scriptedFetch(["REFUSED"]).fetch })).rejects.toThrow(/declined/);
  });

  it("fails cleanly, sending nothing, without a generation model or with bad options", async () => {
    const f = scriptedFetch([]);
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml" }, harness(config("")).deps, { fetch: f.fetch })).rejects.toThrow(/no generation model[\s\S]*Nothing was sent/);
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml" }, harness(config(), { PATH: "/bin" }).deps, { fetch: f.fetch })).rejects.toThrow(/GEN_URL is not set/);
    const h = harness(config());
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml", count: 0 }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--count must be a whole number from 1 to 20/);
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml", kind: "fuzzy" }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--kind must be one of/);
    await expect(runGenerateAssertions({ config: "/work/redteam.yaml", write: true, yaml: true }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--yaml/);
    expect(f.requests).toHaveLength(0);
  });

  it("is registered under `redteam evals` and takes its own --config", async () => {
    const program = new Command().enablePositionalOptions().exitOverride();
    const evals = program.command("redteam").command("evals").option("--config <file>");
    registerGenerateAssertionsCommand(evals, harness(config("")).deps);
    await expect(program.parseAsync(["redteam", "evals", "generate-assertions", "--config", "/work/redteam.yaml", "-n", "2"], { from: "user" })).rejects.toThrow(/no generation model/);
    await expect(program.parseAsync(["redteam", "evals", "generate-assertions"], { from: "user" })).rejects.toThrow(/needs --config/);
  });
});
