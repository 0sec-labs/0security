import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalResults } from "@0/engine";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals, type EvalsRunOptions } from "../redteam-evals.js";
import { evalCheckpoint } from "../redteam-evals-checkpoint.js";

const yaml = `
purpose: Check ticket categories
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: deterministic
evals:
  prompts:
    - {id: terse, template: "{{topic}}"}
  cases:
    - {id: first, vars: {topic: shipping}, assert: [{type: equals, value: shipping}]}
    - {id: second, vars: {topic: billing}, assert: [{type: equals, value: billing}]}
    - {id: third, vars: {topic: returns}, assert: [{type: equals, value: billing}]}
`;
let dir: string, checkpoint: string, config: string;
let sent: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eval-checkpoint-"));
  checkpoint = join(dir, "progress");
  config = join(dir, "eval.yaml");
  writeFileSync(config, yaml);
  sent = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(options: Partial<EvalsRunOptions>, interruptAt = Infinity, env: NodeJS.ProcessEnv = {}): Promise<EvalResults> {
  let stop = () => {};
  const results = join(dir, "results.json");
  const deps = {
    out: () => {}, err: () => {}, env: { A_URL: "https://example.test/v1", A_MODEL: "demo", ...env },
    readText: (file: string) => readFileSync(file, "utf8"),
    writeOutput: (file: string, text: string) => writeFileSync(file, text),
    proc: {
      on(signal: string, handler: () => void) { if (signal === "SIGINT") stop = handler; },
      off() {}, exit() {}, sleep: async () => {},
    },
  } as unknown as RunDeps;
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const content = body.text ?? body.messages.at(-1).content;
    sent.push(content);
    if (sent.length === interruptAt) stop();
    return Response.json({ answer: content, choices: [{ message: { content } }] });
  }) as typeof globalThis.fetch;
  await runRedteamEvals({ config, results, noHistory: true, ...options }, deps, { fetch, now: () => new Date(0) });
  return JSON.parse(readFileSync(results, "utf8"));
}

describe("evaluation checkpoints", () => {
  it("resumes completed cells in matrix order, preserving scores and repeat counts", async () => {
    const settings = { repeat: 2, minPass: 0.6 };
    const uninterrupted = await run(settings);
    sent = [];
    const partial = await run({ checkpoint, ...settings }, 3);
    expect(partial.stopped).toBe(true);
    expect(partial.cells).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(statSync(checkpoint).mode & 0o777).toBe(0o700);
      expect(statSync(join(checkpoint, "0.cell")).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(join(checkpoint, "plan.json"), "utf8")).not.toContain("shipping");
    sent = [];
    const resumed = await run({ resume: checkpoint, ...settings, output: join(dir, "all.jsonl") });
    expect(sent).toEqual(["billing", "billing", "returns", "returns"]);
    expect(resumed.targets).toEqual(uninterrupted.targets);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.cells[0]).toEqual(partial.cells[0]);
    const verdicts = (run: EvalResults) => run.cells.map(({ case: id, status, reply, assertions, repeat }) => ({ id, status, reply, assertions, repeat }));
    expect(verdicts(resumed)).toEqual(verdicts(uninterrupted));
    expect(readFileSync(join(dir, "all.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line).case)).toEqual(["first", "second", "third"]);
    await expect(run({ resume: checkpoint, ...settings })).rejects.toThrow(/already completed/);
  });

  it("rejects changes in selection, repeat count, thresholds, config or a damaged record before sending", async () => {
    await run({ checkpoint }, 1);
    sent = [];
    await expect(run({ checkpoint })).rejects.toThrow(/new directory/);
    for (const change of [{ repeat: 2 }, { filterRange: "0:1" }, { minPass: 0.3 }]) {
      await expect(run({ resume: checkpoint, ...change })).rejects.toThrow(/mismatch/);
    }
    writeFileSync(config, yaml.replace("shipping", "delivery"));
    await expect(run({ resume: checkpoint })).rejects.toThrow(/mismatch/);
    writeFileSync(config, yaml);
    writeFileSync(join(checkpoint, "0.cell"), "{}");
    await expect(run({ resume: checkpoint })).rejects.toThrow(/damaged/);
    expect(sent).toEqual([]);
  });

  it("rejects a changed HTTP deployment before sending, without saving resolved headers", async () => {
    writeFileSync(config, yaml.replace("kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL",
      `kind: http, urlEnv: A_URL, headers: {X-Model: DEPLOYMENT}, bodyTemplate: '{"text":"{{prompt}}"}', responsePath: answer`));
    const env = { DEPLOYMENT: "private-deployment-A" };
    const partial = await run({ checkpoint }, 1, env);
    expect(partial.cells).toHaveLength(1);
    for (const file of ["plan.json", "0.cell"]) expect(readFileSync(join(checkpoint, file), "utf8")).not.toContain(env.DEPLOYMENT);
    sent = [];
    await expect(run({ resume: checkpoint }, Infinity, { DEPLOYMENT: "private-deployment-B" })).rejects.toThrow(/mismatch/);
    expect(sent).toEqual([]);
    await run({ resume: checkpoint }, Infinity, env);
    expect(sent).toEqual(["billing", "returns"]);
  });

  it.skipIf(process.platform === "win32")("protects checkpoints from report and parent symlink aliases", async () => {
    await run({ checkpoint }, 2);
    const plan = join(checkpoint, "plan.json");
    const original = readFileSync(plan, "utf8");
    const output = join(dir, "report.jsonl");
    symlinkSync(plan, output);
    symlinkSync(checkpoint, join(dir, "alias"));
    sent = [];
    for (const file of [output, join(dir, "alias", "new.jsonl")]) {
      await expect(run({ resume: checkpoint, output: file })).rejects.toThrow(/outside/);
    }
    expect(readFileSync(plan, "utf8")).toEqual(original);
    expect(sent).toEqual([]);
  });

  it("preserves cache hits and does not re-send completed cells", async () => {
    const settings = { cache: true, cacheDir: join(dir, "cache") };
    await run({ ...settings, filterRange: "1:2" });
    sent = [];
    await run({ ...settings, checkpoint }, 1);
    sent = [];
    const results = await run({ ...settings, resume: checkpoint });
    expect(sent).toEqual(["returns"]);
    expect(results.cells[1]!.cached).toBe(true);
    expect(results.exitCode).toBe(1);
  });

  it("keeps strict recorded coverage ahead of checkpoint creation", async () => {
    const modelOutputs = join(dir, "replies.json");
    writeFileSync(modelOutputs, JSON.stringify([{ case: "first", output: "shipping" }]));
    await expect(run({ checkpoint, modelOutputs, requireComplete: true })).rejects.toThrow(/require-complete/);
    expect(() => statSync(checkpoint)).toThrow();
    expect(sent).toEqual([]);
  });

  it("refuses oversized matrices and destinations inside progress storage", () => {
    expect(() => evalCheckpoint(checkpoint, false, {}, [join(checkpoint, "0.cell")], () => {})).toThrow(/outside/);
    const store = evalCheckpoint(checkpoint, false, {}, [], () => {});
    expect(() => store.restore(new Array(10_001))).toThrow(/10000/);
  });
});
