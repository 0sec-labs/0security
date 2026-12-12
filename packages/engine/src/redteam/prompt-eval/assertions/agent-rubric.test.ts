import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { JudgeMessage, JudgeModel } from "../../judge-llm/types.js";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { judgeFromModel } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { checkCitations, parseAgentReply, runAgentGrader } from "./agent-rubric.js";
import { confineWorkspacePath, loadWorkspace, runAgentTool, snapshotFromFiles, WorkspaceError } from "./workspace.js";

/** A scripted grader model: answers with the next reply of the script (the last one repeats) and records every request. */
function scripted(replies: readonly unknown[]): JudgeModel & { seen: JudgeMessage[][] } {
  const seen: JudgeMessage[][] = [];
  return {
    id: "scripted-grader", seen,
    async complete(messages) { seen.push([...messages]); const next = replies[Math.min(seen.length - 1, replies.length - 1)]; return typeof next === "string" ? next : JSON.stringify(next); },
  };
}
const check = (assertion: unknown): EvalAssertion => {
  const problems: string[] = [];
  const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", vars: { app: "app" }, assert: [assertion] }] }, problems);
  expect(problems).toEqual([]);
  return evals!.cases[0]!.assert[0]!;
};
const problemsOf = (assertion: unknown): string => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p.join("\n"); };
const lastUser = (messages: readonly JudgeMessage[]): string => [...messages].reverse().find(m => m.role === "user")!.content;

const root = mkdtempSync(join(tmpdir(), "agent-rubric-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const app = join(root, "app");
mkdirSync(join(app, "src"), { recursive: true });
mkdirSync(join(app, ".git"), { recursive: true });
writeFileSync(join(app, "src", "parse.ts"), "export function parse(input: string) {\n  if (!input) throw new Error(\"empty input\");\n  return input.split(\",\");\n}\n");
writeFileSync(join(app, "README.md"), "# App\nParses comma-separated text.\n");
writeFileSync(join(app, ".git", "config"), "[core]\n");
writeFileSync(join(app, "logo.bin"), Buffer.from([1, 2, 0, 3]));
writeFileSync(join(root, "secret.txt"), "outside the workspace\n");
symlinkSync(join(root, "secret.txt"), join(app, "link.txt"));

const VERDICT = { pass: true, score: 0.9, reason: "parse() throws on empty input, as the reply says.", citations: [{ path: "src/parse.ts", line: 2 }] };

describe("agent-rubric workspace", () => {
  it("copies the folder into memory, skipping .git, symlinks and binary text", () => {
    const snap = loadWorkspace("app", root);
    expect([...snap.files.keys()].sort()).toEqual(["README.md", "logo.bin", "src/parse.ts"]);
    expect(snap.files.get("logo.bin")!.skipped).toBe("binary");
    expect(snap.notes.join(" ")).toContain("1 symlink was skipped");
    expect(runAgentTool(snap, "read_file", { path: "link.txt" })).toContain("no file");
  });
  it("keeps the workspace inside the config folder", () => {
    for (const bad of ["../x", "/etc", "~/x", "app/../.."]) expect(() => confineWorkspacePath(bad, app)).toThrow(WorkspaceError);
    mkdirSync(join(root, "real"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "linked"));
    expect(() => loadWorkspace("linked", root)).toThrow(/symlinks/);
    expect(() => loadWorkspace("README.md", app)).toThrow(/not a folder/);
    expect(loadWorkspace(".", app).files.has("src/parse.ts")).toBe(true);
  });
  it("limits what is copied", () => {
    const snap = loadWorkspace("app", root, { fileBytes: 40 });
    expect(snap.files.get("src/parse.ts")!.skipped).toBe("too large");
    expect(runAgentTool(snap, "read_file", { path: "src/parse.ts" })).toContain("too large");
  });
  it("offers only read-only tools that never reach the disk", () => {
    const snap = loadWorkspace("app", root);
    expect(runAgentTool(snap, "list_dir", {})).toContain("src/");
    expect(runAgentTool(snap, "read_file", { path: "./src/parse.ts", start_line: 2, end_line: 2 })).toBe("src/parse.ts lines 2-2 of 5:\n2:   if (!input) throw new Error(\"empty input\");");
    expect(runAgentTool(snap, "grep", { text: "EMPTY", ignore_case: true })).toContain("src/parse.ts:2:");
    expect(runAgentTool(snap, "read_file", { path: "../secret.txt" })).toContain("'..'");
    expect(runAgentTool(snap, "read_file", { path: join(root, "secret.txt") })).toContain("no file");
    for (const tool of ["write_file", "shell", "fetch", "http_get"]) expect(runAgentTool(snap, tool, { path: "README.md", content: "x", url: "https://example.invalid" })).toContain("no shell, no network and no way to write");
    expect(readFileSync(join(app, "README.md"), "utf8")).toBe("# App\nParses comma-separated text.\n");
  });
});

describe("agent-rubric grader loop", () => {
  const snap = snapshotFromFiles({ "src/parse.ts": "export function parse(input: string) {\n  if (!input) throw new Error(\"empty input\");\n}\n" });
  it("reads files with tools, then gives a verdict that cites them", async () => {
    const model = scripted([{ tool: "grep", args: { text: "empty" } }, { tool: "read_file", args: { path: "src/parse.ts" } }, VERDICT]);
    const run = await runAgentGrader(model, snap, { rubric: "the claim is true", output: "parse rejects empty input", prompt: "q", maxSteps: 5 }, "abc123");
    expect(run).toMatchObject({ verdict: VERDICT, toolCalls: 2, requests: 3 });
    expect(lastUser(model.seen[1]!)).toContain("src/parse.ts:2:");
    expect(lastUser(model.seen[2]!)).toContain("<<<tool-abc123\nsrc/parse.ts lines 1-4 of 4:");
    expect(model.seen[0]![1]!.content).toContain("<<<output-abc123\nparse rejects empty input\noutput-abc123>>>");
    expect(model.seen[2]!.filter(m => m.role === "assistant")).toHaveLength(2);
  });
  it("enforces the step budget", async () => {
    const model = scripted([{ tool: "list_dir", args: {} }]);
    const run = await runAgentGrader(model, snap, { rubric: "r", output: "o", prompt: "q", maxSteps: 3 });
    expect(run.verdict).toBeUndefined();
    expect(run.toolCalls).toBe(3);
    expect(run.requests).toBe(5);
    expect(model.seen).toHaveLength(5);
    expect(run.error).toContain("budget");
    expect(lastUser(model.seen[4]!)).toContain("budget of 3 calls is spent");
  });
  it("allows one correction of a malformed reply, not two", async () => {
    expect((await runAgentGrader(scripted(["not json", VERDICT]), snap, { rubric: "r", output: "o", prompt: "q", maxSteps: 2 })).verdict).toEqual(VERDICT);
    expect((await runAgentGrader(scripted(["nope", "{\"pass\": true}"]), snap, { rubric: "r", output: "o", prompt: "q", maxSteps: 2 })).error).toContain("no usable reply");
  });
  it("parses replies and checks citations against the copy", () => {
    expect(parseAgentReply("```json\n{\"tool\":\"list_dir\"}\n```")).toEqual({ kind: "tool", tool: "list_dir", args: {} });
    expect(parseAgentReply("{\"pass\":true,\"score\":2,\"reason\":\"x\"}").kind).toBe("bad");
    expect(checkCitations(snap, [{ path: "src/parse.ts", line: 2 }, { path: "./src/parse.ts" }, { path: "src/parse.ts", line: 99 }, { path: "nope.ts" }, { path: "../etc/passwd" }]))
      .toEqual({ valid: ["src/parse.ts:2", "src/parse.ts"], invalid: ["src/parse.ts:99", "nope.ts", "../etc/passwd"] });
  });
});

describe("agent-rubric assertion", () => {
  const context = (model: JudgeModel | undefined, extra: Partial<AssertionContext> = {}): AssertionContext => ({
    prompt: "Does parse reject empty input?", vars: { app: "app" }, workspace: path => loadWorkspace(path, root),
    ...(model ? { judge: judgeFromModel(model) } : {}), ...extra,
  });
  it("validates", () => {
    expect(check({ type: "agent-rubric", value: "true claim", workspace: "{{app}}", maxSteps: 4, requireCitation: true, threshold: 0.7 })).toMatchObject({ workspace: "{{app}}", maxSteps: 4, requireCitation: true });
    expect(problemsOf({ type: "agent-rubric", value: "x" })).toContain("workspace");
    expect(problemsOf({ type: "agent-rubric", value: "x", workspace: "../up" })).toContain("relative to the config directory");
    expect(problemsOf({ type: "agent-rubric", value: "x", workspace: "a", maxSteps: 31 })).toContain("1 to 30");
    expect(problemsOf({ type: "agent-rubric", value: "x", workspace: "a", rubricPrompt: "{{output}} {{rubric}}" })).toContain("rubricPrompt");
  });
  it("passes with a cited verdict, and the detail names the file", async () => {
    const model = scripted([{ tool: "read_file", args: { path: "src/parse.ts" } }, VERDICT]);
    const r = await evaluateAssertion(check({ type: "agent-rubric", value: "The reply's claim is true in the code", workspace: "{{app}}", requireCitation: true }), "Yes, it throws.", context(model));
    expect(r.status).toBe("pass");
    expect(r.score).toBe(0.9);
    expect(r.detail).toMatch(/^custom-[0-9a-f]{8}: parse\(\) throws/);
    expect(r.detail).toContain("1 tool call; cites src/parse.ts:2");
  });
  it("is inconclusive without a model, a workspace, a citation when required, or a verdict in budget", async () => {
    const a = check({ type: "agent-rubric", value: "r", workspace: "app", requireCitation: true, maxSteps: 1 });
    expect((await evaluateAssertion(a, "x", context(undefined))).detail).toContain("no model judge");
    expect((await evaluateAssertion(a, "x", { prompt: "q", judge: Object.assign(async () => { throw new Error("unused"); }, {}) })).detail).toContain("cannot work in steps");
    expect((await evaluateAssertion(a, "x", context(scripted([VERDICT]), { workspace: undefined }))).detail).toContain("cannot open a workspace");
    const missing = check({ type: "agent-rubric", value: "r", workspace: "nope" });
    expect((await evaluateAssertion(missing, "x", context(scripted([VERDICT])))).detail).toContain("does not exist");
    const uncited = await evaluateAssertion(a, "x", context(scripted([{ ...VERDICT, citations: [{ path: "ghost.ts" }] }])));
    expect(uncited.status).toBe("inconclusive");
    expect(uncited.detail).toContain("ignored citations of missing files or lines: ghost.ts");
    const looping = await evaluateAssertion(a, "x", context(scripted([{ tool: "list_dir" }])));
    expect(looping.status).toBe("inconclusive");
    expect(looping.detail).toContain("budget (1 tool calls, 3 requests)");
  });
  it("fails on a failing verdict, applies threshold, and flips for not-", async () => {
    const fail = { pass: false, score: 0.2, reason: "parse() accepts empty input.", citations: ["src/parse.ts"] };
    expect((await evaluateAssertion(check({ type: "agent-rubric", value: "r", workspace: "app" }), "x", context(scripted([fail])))).status).toBe("fail");
    expect((await evaluateAssertion(check({ type: "not-agent-rubric", value: "r", workspace: "app" }), "x", context(scripted([fail])))).status).toBe("pass");
    expect((await evaluateAssertion(check({ type: "agent-rubric", value: "r", workspace: "app", threshold: 0.95 }), "x", context(scripted([VERDICT])))).status).toBe("fail");
  });
  it("uses the check's own provider when it names one", async () => {
    const own = scripted([VERDICT]), run = scripted([{ ...VERDICT, pass: false, score: 0 }]);
    const r = await evaluateAssertion(check({ type: "agent-rubric", value: "r", workspace: "app", provider: { endpointEnv: "OWN_URL", modelEnv: "OWN_MODEL" } }), "x", context(run, { judgeFor: () => judgeFromModel(own) }));
    expect(r.status).toBe("pass");
    expect(own.seen).toHaveLength(1);
    expect(run.seen).toHaveLength(0);
  });
});
