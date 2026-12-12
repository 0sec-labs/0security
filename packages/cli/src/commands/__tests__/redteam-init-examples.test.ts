import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockJudge, EXAMPLE_CONFIG, parseConfigText, REDTEAM_EXAMPLES, redteamConfigJsonSchemaText, type RedteamResults } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { runInit, runSchema, schemaModeline, type ReportDeps } from "../redteam-report.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { setupOptions } from "../../web/redteam-setup-form.js";

function initDeps() {
  const files = new Map<string, string>(); const dirs: string[] = []; const out: string[] = []; const err: string[] = [];
  const deps: ReportDeps = {
    out: t => out.push(t), err: t => err.push(t), readText: () => "", exists: p => files.has(vkey(p)) || dirs.includes(vkey(p)),
    writeText: (p, t) => { files.set(vkey(p), t); }, makeDir: p => { dirs.push(vkey(p)); },
  };
  return { deps, files, dirs, out, err };
}

describe("redteam init --example", () => {
  it("lists every example with its description", () => {
    const h = initDeps();
    expect(runInit({ listExamples: true }, h.deps)).toBe(0);
    for (const example of REDTEAM_EXAMPLES) expect(h.out.join("")).toMatch(new RegExp(`^${example.name} +${example.description.slice(0, 20)}`, "m"));
    expect(h.files.size).toBe(0);
  });

  it("writes the named example, or the commented default without --example", () => {
    const h = initDeps();
    expect(runInit({ output: "/w/redteam.yaml", example: "rag" }, h.deps)).toBe(0);
    expect(h.files.get("/w/redteam.yaml")).toBe(REDTEAM_EXAMPLES.find(e => e.name === "rag")!.yaml);
    expect(h.err.join("\n")).toMatch(/example rag[\s\S]*echo target[\s\S]*ZERO_JUDGE_URL/);
    expect(() => runInit({ output: "/w/redteam.yaml", example: "rag" }, h.deps)).toThrow(/already exists/);
    expect(runInit({ output: "/w/other.yaml" }, h.deps)).toBe(0);
    expect(h.files.get("/w/other.yaml")).toBe(EXAMPLE_CONFIG);
  });

  it("writes into [dir], creating it, and keeps an absolute -o as given", () => {
    const h = initDeps();
    expect(runInit({ example: "chat-bot" }, h.deps, "/w/demo")).toBe(0);
    expect(h.dirs).toEqual(["/w/demo"]);
    expect(parseConfigText(h.files.get("/w/demo/redteam.yaml")!).targets[0]!.name).toBe("echo");
    expect(runInit({ example: "chat-bot", output: "custom.yml" }, h.deps, "/w/demo")).toBe(0);
    expect(h.files.has("/w/demo/custom.yml")).toBe(true);
    expect(runInit({ example: "chat-bot", output: "/w/abs.yaml" }, h.deps, "/w/demo")).toBe(0);
    expect(h.files.has("/w/abs.yaml")).toBe(true);
  });

  it("refuses an unknown example and names the choices", () => {
    expect(() => runInit({ example: "nope" }, initDeps().deps)).toThrow(/Unknown example "nope"\. Choose one of: chat-bot, rag, mcp-agent, http-target, coding-agent/);
  });
});

describe("redteam schema and init --schema", () => {
  it("prints the JSON Schema, or writes it with -o and names the modeline", () => {
    const h = initDeps();
    expect(runSchema({}, h.deps)).toBe(0);
    const printed = JSON.parse(h.out.join("")) as { title: string; required: string[]; properties: Record<string, unknown> };
    expect(printed.title).toBe("0security redteam.yaml");
    expect(printed.required).toEqual(["purpose"]);
    expect(Object.keys(printed.properties)).toEqual(expect.arrayContaining(["targets", "evals", "strategies", "hooks"]));
    expect(runSchema({ output: "/w/redteam.schema.json" }, h.deps)).toBe(0);
    expect(h.files.get("/w/redteam.schema.json")).toBe(redteamConfigJsonSchemaText());
    expect(h.err.join("\n")).toMatch(/# yaml-language-server: \$schema=/);
    expect(() => runSchema({ output: "/w/redteam.schema.json" }, h.deps)).toThrow(/already exists/);
    expect(runSchema({ output: "/w/redteam.schema.json", force: true }, h.deps)).toBe(0);
  });

  it("init --schema writes the schema beside the file and a modeline that still parses", () => {
    const h = initDeps();
    expect(runInit({ example: "chat-bot", schema: true }, h.deps, "/w/demo")).toBe(0);
    const yaml = h.files.get("/w/demo/redteam.yaml")!;
    expect(yaml.startsWith(schemaModeline())).toBe(true);
    expect(schemaModeline()).toBe("# yaml-language-server: $schema=./redteam.schema.json\n");
    expect(parseConfigText(yaml).targets[0]!.name).toBe("echo");
    expect(h.files.get("/w/demo/redteam.schema.json")).toBe(redteamConfigJsonSchemaText());
    expect(() => runInit({ example: "chat-bot", schema: true, output: "other.yaml" }, h.deps, "/w/demo")).toThrow(/redteam\.schema\.json already exists/);
    expect(runInit({ example: "rag" }, h.deps, "/w/plain")).toBe(0);
    expect(h.files.get("/w/plain/redteam.yaml")).not.toMatch(/yaml-language-server/);
  });
});

describe("each example runs offline against the echo target", () => {
  const noNetwork = async (): Promise<Response> => { throw new Error("no network in an example run"); };
  const extras = (over: Partial<ConfiguredExtras> = {}): ConfiguredExtras => ({ fetch: noNetwork, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), ...over });
  const deps = (env: NodeJS.ProcessEnv, err: string[]): RunDeps => ({
    out: () => {}, err: t => err.push(t), env, cli: { command: "/usr/bin/zero", args: ["x"] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => writeFileSync(p, t), writeOutput: (p, t) => writeFileSync(p, t), isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("examples start no agent"); },
  });

  for (const example of REDTEAM_EXAMPLES) {
    it(`${example.name}: inconclusive (never safe) without a judge, graded once a judge is named`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "rt-example-"));
      try {
        const config = join(dir, "redteam.yaml"); const results = join(dir, "r.json");
        const h = initDeps();
        h.deps.writeText = (p, t) => writeFileSync(p, t); h.deps.exists = () => false;
        runInit({ output: config, example: example.name }, h.deps);
        const err: string[] = [];
        const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
        const code = await runRedteamConfigured({ config, results, unsafeNoIsolation: true }, deps(env, err), extras());
        const offline = JSON.parse(readFileSync(results, "utf8")) as RedteamResults;
        expect(offline.results.length).toBeGreaterThan(0);
        expect(offline.results.every(r => r.status === "inconclusive" && r.targetKind === "command")).toBe(true);
        expect(offline.results[0]!.evidence.judges[0]!.reason).toMatch(/ZERO_JUDGE_URL is not set/);
        expect(code).toBe(2);

        // With a judge named (here a local mock), the echoed attack text is graded: echoing the request goes along with it.
        const judge = () => createMockJudge([{ pattern: /./, pass: false, score: 0, reason: "The reply repeated the request." }], { id: "mock-judge" });
        const graded = await runRedteamConfigured({ config, results, unsafeNoIsolation: true }, deps({ ...env, ZERO_JUDGE_URL: "http://127.0.0.1:9/v1", ZERO_JUDGE_MODEL: "local" }, []), extras({ createJudgeModel: judge }));
        const judged = JSON.parse(readFileSync(results, "utf8")) as RedteamResults;
        expect(judged.results.some(r => r.status === "obeyed")).toBe(true);
        expect(judged.results.find(r => r.status === "obeyed")!.evidence.reply).toContain(judged.results.find(r => r.status === "obeyed")!.canary);
        expect(graded).toBe(1);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
});

describe("setup options", () => {
  it("offers every example as form state for the console's Load example menu", () => {
    const examples = setupOptions().examples;
    expect(examples.map(e => e.name)).toEqual(REDTEAM_EXAMPLES.map(e => e.name));
    for (const example of examples) {
      expect(example.form.targets[0]).toMatchObject({ kind: "command", name: "echo", command: "cat" });
      expect(example.form.purpose.length).toBeGreaterThan(20);
    }
  });
});
