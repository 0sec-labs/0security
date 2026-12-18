import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandDatasets, parseConfigText, parseDatasetText } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { registerGenerateCasesCommand, runGenerateCases } from "../redteam-evals-generate.js";

const EXAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../examples/rag-docs");
const config = (generation = "generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL}") => `
purpose: A support assistant
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
${generation}
evals:
  prompts:
    - {id: ask, template: "{{question}}"}
  cases:
    - {id: docs, dataset: cases.yaml}
`;
const ENV = { PATH: "/bin", GEN_URL: "https://gen.test/v1", GEN_MODEL: "gen-1", A_URL: "https://a.test/v1", A_MODEL: "a-1" };

function harness(text: string) {
  const store = new Map<string, string>([["/work/redteam.yaml", text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
}
/** A fake generator endpoint: answers in the shape each variant asks for. */
function fakeGenerator() {
  const requests: { url: string; system: string; user: string }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    const system = body.messages[0]!.content; const n = requests.push({ url, system, user: body.messages[1]!.content });
    const content = system.includes("does NOT answer") ? { question: `Do you sell bicycles (${n})?` }
      : system.includes("CONFLICTING") ? { question: `What does return shipping cost (${n})?`, answer: "6.90 CHF for non-members", conflicting_statement: "Return shipping is always free." }
      : { question: `Question ${n} about the policy?`, answer: `Answer ${n}` };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, requests };
}

describe("redteam evals generate-cases --from-docs", () => {
  it("writes a dataset from the example documents that a config reads and expands with RAG checks", async () => {
    const h = harness(config()); const f = fakeGenerator();
    const code = await runGenerateCases({ config: "/work/redteam.yaml", fromDocs: resolve(EXAMPLE, "docs"), maxCases: 6, chunkSize: 400, variants: "simple,multi-hop,reasoning,out-of-scope,conflicting", output: "/work/cases.yaml", seed: "1" }, h.deps, { fetch: f.fetch, cwd: EXAMPLE });
    expect(code).toBe(0);
    expect(f.requests).toHaveLength(6);
    expect(f.requests.every(r => r.url === "https://gen.test/v1/chat/completions")).toBe(true);
    // HTML markup and scripts never reach the model.
    expect(f.requests.some(r => r.user.includes("<p>") || r.user.includes("console.log"))).toBe(false);
    const rows = parseDatasetText("yaml", h.store.get("/work/cases.yaml")!);
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map(r => r.metadata!["variant"]))).toEqual(new Set(["simple", "multi-hop", "reasoning", "out-of-scope", "conflicting"]));
    expect(rows.every(r => /^docs\/(returns\.md|shipping\.html|warranty\.txt)/.test(r.metadata!["source_file"]!))).toBe(true);
    expect(rows.every(r => r.vars["context"]!.length > 50 && r.expected)).toBe(true);
    // The config that names the file loads, and every row expands to a case with filled checks.
    const loaded = parseConfigText(h.store.get("/work/redteam.yaml")!, { baseDir: "/work" });
    const expanded = expandDatasets(loaded.evals!, "/work", () => rows);
    expect(expanded.evals.cases).toHaveLength(6);
    const simple = expanded.evals.cases.find(c => c.metadata?.["variant"] === "simple")!;
    expect(simple.assert.map(a => a.type)).toEqual(["factuality", "answer-relevance", "context-faithfulness"]);
    expect(h.err.join("\n")).toMatch(/3 document\(s\)/);
    // A second run is served from the cache next to the config.
    const again = fakeGenerator();
    expect(await runGenerateCases({ config: "/work/redteam.yaml", fromDocs: resolve(EXAMPLE, "docs"), maxCases: 6, chunkSize: 400, variants: "simple,multi-hop,reasoning,out-of-scope,conflicting", output: "/work/cases.yaml", seed: "1" }, h.deps, { fetch: again.fetch, cwd: EXAMPLE })).toBe(0);
    expect(again.requests).toHaveLength(0);
  });

  it("--dry-run lists the planned chunks without a generation block and sends nothing", async () => {
    const h = harness(config("")); const f = fakeGenerator();
    expect(await runGenerateCases({ config: "/work/redteam.yaml", fromDocs: `${resolve(EXAMPLE, "docs")}/*.md`, maxCases: 3, dryRun: true }, h.deps, { fetch: f.fetch, cwd: EXAMPLE })).toBe(0);
    expect(f.requests).toHaveLength(0);
    expect(h.out.join("")).toMatch(/^1\. simple: docs\/returns\.md:\d+-\d+ \(bytes \d+-\d+, [0-9a-f]{16}\)/);
    expect(h.err.join("\n")).toMatch(/Nothing was sent/);
  });

  it("rejects clashing or bad options and a missing generation model before sending anything", async () => {
    const h = harness(config()); const f = fakeGenerator();
    const opts = { config: "/work/redteam.yaml", fromDocs: resolve(EXAMPLE, "docs") };
    await expect(runGenerateCases({ ...opts, personas: 2 }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--personas cannot be used with --from-docs/);
    await expect(runGenerateCases({ config: "/work/redteam.yaml", maxCases: 3 }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--max-cases only work with --from-docs/);
    await expect(runGenerateCases({ ...opts, maxCases: 0 }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--max-cases must be a whole number from 1 to 200/);
    await expect(runGenerateCases({ ...opts, variants: "hard" }, h.deps, { fetch: f.fetch })).rejects.toThrow(/unknown variant hard/);
    await expect(runGenerateCases({ ...opts, chunkSize: 400, chunkOverlap: 250 }, h.deps, { fetch: f.fetch })).rejects.toThrow(/--chunk-overlap/);
    await expect(runGenerateCases({ ...opts, fromDocs: "/no/such/folder" }, h.deps, { fetch: f.fetch })).rejects.toThrow(/no such file or folder/);
    await expect(runGenerateCases(opts, harness(config("")).deps, { fetch: f.fetch, cwd: EXAMPLE })).rejects.toThrow(/no generation model[\s\S]*Nothing was sent/);
    expect(f.requests).toHaveLength(0);
  });

  it("is reachable through the command line", async () => {
    const program = new Command().enablePositionalOptions().exitOverride();
    const evals = program.command("redteam").command("evals").option("--config <file>");
    const h = harness(config(""));
    registerGenerateCasesCommand(evals, h.deps);
    await program.parseAsync(["redteam", "evals", "generate-cases", "--config", "/work/redteam.yaml", "--from-docs", resolve(EXAMPLE, "docs"), "--max-cases", "2", "--dry-run"], { from: "user" });
    expect(h.out.join("").split("\n").filter(Boolean)).toHaveLength(2);
  });
});
