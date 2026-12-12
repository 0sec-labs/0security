import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { JudgeMessage, JudgeModel } from "@0/engine";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";

const ENV = { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", ZERO_JUDGE_URL: "http://localhost:11434/v1", ZERO_JUDGE_MODEL: "grader-1" };
const dir = mkdtempSync(join(tmpdir(), "agent-rubric-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "app", "src"), { recursive: true });
writeFileSync(join(dir, "app", "src", "parse.ts"), "export function parse(input: string) {\n  if (!input) throw new Error(\"empty input\");\n}\n");
const configPath = resolve(dir, "redteam.yaml");
const config = (workspace: string) => `
purpose: A coding assistant
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
judge: {mode: llm}
evals:
  prompts:
    - {id: p, template: "Does parse reject empty input?"}
  cases:
    - id: claim
      assert: [{type: agent-rubric, value: "The reply's claim is true in the code", workspace: ${workspace}, maxSteps: 3, requireCitation: true}]
`;
function harness(text: string) {
  const store = new Map<string, string>([[configPath, text]]);
  const out: string[] = []; const err: string[] = [];
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: ENV, cli: { command: "x", args: [] },
    readText: p => { const v = store.get(resolve(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
    writeText: (p, t) => { store.set(resolve(p), t); }, writeOutput: (p, t) => { store.set(resolve(p), t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  return { deps, store, out, err };
}
const chat = async (): Promise<Response> => new Response(JSON.stringify({ choices: [{ message: { content: "Yes, it throws on empty input." } }] }), { status: 200, headers: { "content-type": "application/json" } });
/** A scripted grader: reads the file, then cites it. */
const scripted = () => {
  const seen: JudgeMessage[][] = [];
  const replies = [{ tool: "read_file", args: { path: "src/parse.ts" } }, { pass: true, score: 0.95, reason: "parse() throws on empty input.", citations: [{ path: "src/parse.ts", line: 2 }] }];
  const model: JudgeModel = { id: "grader-1", async complete(messages) { seen.push([...messages]); return JSON.stringify(replies[Math.min(seen.length - 1, 1)]); } };
  return { seen, model };
};

describe("redteam evals with agent-rubric", () => {
  it("grades with the run's judge model over the workspace under the config folder", async () => {
    const h = harness(config("app")); const grader = scripted();
    const code = await runRedteamEvals({ config: configPath, results: join(dir, "r.json"), noHistory: true }, h.deps, { fetch: chat as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => grader.model });
    expect(code).toBe(0);
    const cell = (JSON.parse(h.store.get(join(dir, "r.json"))!) as { cells: { status: string; assertions: { detail: string }[] }[] }).cells[0]!;
    expect(cell.status).toBe("pass");
    expect(cell.assertions[0]!.detail).toContain("cites src/parse.ts:2");
    expect(grader.seen).toHaveLength(2);
    expect(grader.seen[1]!.at(-1)!.content).toContain("throw new Error");
  });
  it("--validate reports a workspace folder that does not exist", async () => {
    const h = harness(config("missing"));
    expect(await runRedteamEvals({ config: configPath, validate: true }, h.deps, { fetch: chat as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z") })).toBe(2);
    expect(h.out.join("")).toContain("workspace: missing does not exist");
    const ok = harness(config("app"));
    expect(await runRedteamEvals({ config: configPath, validate: true }, ok.deps, { fetch: chat as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z") })).toBe(0);
    expect(ok.out.join("")).toContain("agent-rubric workspace app: found");
  });
});
