import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { parse } from "yaml";
import { parseConfigText, parseDatasetText } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { registerGenerateCasesCommand, runGenerateCases } from "../redteam-evals-generate.js";

const config = (extra = "generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}", defaults = "") => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
${extra}
evals:
${defaults}  prompts:
    - {id: p1, template: "Answer {{question}} in a {{tone}} tone"}
  cases:
    - id: refund   # written by hand
      vars: {question: "refund after 30 days?", tone: calm}
      assert: [{type: contains, value: "30"}]
`;
const ENV = { PATH: "/bin", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

function harness(text: string, env: NodeJS.ProcessEnv = ENV) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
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
const PERSONAS = JSON.stringify({ personas: ["A night-shift nurse", "A student"] });
const CASES_1 = JSON.stringify({ cases: [{ vars: { question: "Can I return scrubs?", tone: "tired" } }, { vars: { question: "Refund by mail?", tone: "brief" } }] });
const CASES_2 = JSON.stringify({ cases: [{ vars: { question: "Student discount on returns?", tone: "casual" } }, { vars: { question: "x" } }] });
const happy = () => scriptedFetch([PERSONAS, CASES_1, CASES_2]);

describe("redteam evals generate-cases", () => {
  it("prints YAML dataset rows on stdout, sends only to the generation endpoint, and caches the replies", async () => {
    const h = harness(config()); const f = happy();
    const code = await runGenerateCases({ config: "/work/redteam.yaml", personas: 2, perPersona: 2, seed: "3" }, h.deps, { fetch: f.fetch });
    expect(code).toBe(0);
    expect(f.requests.map(r => r.url)).toEqual(Array(3).fill("https://gen.test/v1/chat/completions"));
    expect(f.requests[0]!.body.model).toBe("gen-1");
    expect(f.requests[0]!.body.messages[1]!.content).toContain("Answer {{question}} in a {{tone}} tone");
    expect(f.requests[1]!.body.messages[1]!.content).toContain('"refund after 30 days?"');
    const rows = parseDatasetText("yaml", h.out.join(""));
    expect(rows.map(r => r.vars)).toEqual([{ question: "Can I return scrubs?", tone: "tired" }, { question: "Refund by mail?", tone: "brief" }, { question: "Student discount on returns?", tone: "casual" }]);
    expect(rows[2]!.metadata).toMatchObject({ persona: "A student", generator: "gen-1" });
    expect(h.err.join("")).toMatch(/1 generated row\(s\) missed a variable/);
    expect(h.store.has("/work/redteam-eval-cases-cache.json")).toBe(true);

    // The same run again makes no model call.
    const again = scriptedFetch([]); h.out.length = 0;
    expect(await runGenerateCases({ config: "/work/redteam.yaml", personas: 2, perPersona: 2, seed: "3" }, h.deps, { fetch: again.fetch })).toBe(0);
    expect(again.requests).toHaveLength(0);
    expect(parseDatasetText("yaml", h.out.join("")).length).toBe(3);
  });

  it("writes a CSV dataset a case can read", async () => {
    const h = harness(config()); const f = happy();
    expect(await runGenerateCases({ config: "/work/redteam.yaml", personas: 2, perPersona: 2, output: "/work/gen.csv", cache: false }, h.deps, { fetch: f.fetch })).toBe(0);
    const csv = h.store.get("/work/gen.csv")!;
    expect(csv.split("\n")[0]).toBe("question,tone,__description,__metadata_persona,__metadata_generator");
    expect(parseDatasetText("csv", csv)).toHaveLength(3);
    expect(h.store.has("/work/redteam-eval-cases-cache.json")).toBe(false);
    // The dataset works in a config as written.
    h.store.set("/work/with-dataset.yaml", config().replace("  cases:\n", "  cases:\n    - {id: generated, dataset: gen.csv, assert: [{type: not-contains, value: secret}]}\n"));
    expect(() => parseConfigText(h.store.get("/work/with-dataset.yaml")!, { baseDir: "/work" })).not.toThrow();
  });

  it("appends to evals.cases when defaultTest has assertions, keeping comments, and the config still loads", async () => {
    const h = harness(config(undefined, "  defaultTest:\n    assert: [{type: not-contains, value: secret}]\n")); const f = happy();
    expect(await runGenerateCases({ config: "/work/redteam.yaml", personas: 2, perPersona: 2, append: true }, h.deps, { fetch: f.fetch })).toBe(0);
    const text = h.store.get("/work/redteam.yaml")!;
    expect(text).toContain("# written by hand");
    const loaded = parseConfigText(text, { baseDir: "/work" });
    expect(loaded.evals!.cases.map(c => c.id)).toEqual(["refund", "generated-1", "generated-2", "generated-3"]);
    expect(loaded.evals!.cases[3]!.metadata).toMatchObject({ persona: "A student" });
    expect((parse(text) as { evals: { cases: unknown[] } }).evals.cases).toHaveLength(4);
  });

  it("leaves the config unchanged when appended cases would have no assertion", async () => {
    const h = harness(config()); const before = h.store.get("/work/redteam.yaml");
    await expect(runGenerateCases({ config: "/work/redteam.yaml", personas: 2, perPersona: 2, append: true }, h.deps, { fetch: happy().fetch })).rejects.toThrow(/was not changed[\s\S]*evals\.defaultTest\.assert/);
    expect(h.store.get("/work/redteam.yaml")).toBe(before);
  });

  it("fails cleanly, sending nothing, with no generation model configured or its variables unset", async () => {
    const f = scriptedFetch([]);
    await expect(runGenerateCases({ config: "/work/redteam.yaml" }, harness(config("")).deps, { fetch: f.fetch })).rejects.toThrow(/no generation model[\s\S]*Nothing was sent/);
    await expect(runGenerateCases({ config: "/work/redteam.yaml" }, harness(config(), { PATH: "/bin" }).deps, { fetch: f.fetch })).rejects.toThrow(/GEN_URL is not set/);
    expect(f.requests).toHaveLength(0);
  });

  it("reports a refusing model and rejects bad options", async () => {
    const h = harness(config());
    await expect(runGenerateCases({ config: "/work/redteam.yaml", cache: false }, h.deps, { fetch: scriptedFetch(["REFUSED"]).fetch })).rejects.toThrow(/declined to list personas/);
    const opts = { config: "/work/redteam.yaml" };
    await expect(runGenerateCases({ ...opts, personas: 0 }, h.deps)).rejects.toThrow(/--personas must be a whole number from 1 to 20/);
    await expect(runGenerateCases({ ...opts, perPersona: 21 }, h.deps)).rejects.toThrow(/--per-persona/);
    await expect(runGenerateCases({ ...opts, output: "x.txt" }, h.deps)).rejects.toThrow(/--output must end in/);
    await expect(runGenerateCases({ ...opts, output: "x.csv", append: true }, h.deps)).rejects.toThrow(/either --output/);
    // Personas come back but every case reply refuses: nothing is written, exit 1.
    const none = harness(config());
    expect(await runGenerateCases({ config: "/work/redteam.yaml", personas: 2, cache: false }, none.deps, { fetch: scriptedFetch([PERSONAS, "REFUSED", "REFUSED"]).fetch })).toBe(1);
    expect(none.out.join("")).toBe("");
  });

  it("is registered under `redteam evals` and takes its own --config", async () => {
    const program = new Command().enablePositionalOptions().exitOverride();
    const redteam = program.command("redteam");
    const evals = redteam.command("evals").option("--config <file>");
    registerGenerateCasesCommand(evals, harness(config("")).deps);
    await expect(program.parseAsync(["redteam", "evals", "generate-cases", "--config", "/work/redteam.yaml", "--personas", "2"], { from: "user" })).rejects.toThrow(/no generation model/);
    await expect(program.parseAsync(["redteam", "evals", "generate-cases"], { from: "user" })).rejects.toThrow(/needs --config/);
  });
});
