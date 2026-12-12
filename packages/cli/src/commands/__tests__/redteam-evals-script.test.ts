import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { UsageError } from "../output.js";
import { agentSandboxAvailable, scriptSandboxSupport } from "@0/engine";

const NO_SANDBOX = { available: () => ({ ok: false as const, reason: "no backend here" }), execPath: process.execPath, findNode: () => null };

const has = (cmd: string, args: string[]): boolean => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };
const hasNode = has("node", ["--version"]);
const hasPython = has("python3", ["-c", "import sys"]);
if (!hasNode) console.warn("script eval tests for node skipped: node is not on PATH");
if (!hasPython) console.warn("script eval tests for python skipped: python3 is not on PATH");

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "evals-script-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function harness(configText: string, extraEnv: Record<string, string> = {}, fetchImpl: typeof fetch = async () => { throw new Error("no network"); }, depsExtra: Partial<RunDeps> = {}) {
  const out: string[] = []; const err: string[] = []; const written = new Map<string, string>();
  const config = join(dir, "redteam.yaml");
  writeFileSync(config, configText);
  const deps: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", SECRET_TOKEN: "do-not-leak", ...extraEnv }, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); }, ...depsExtra,
  };
  const run = (options: { unsafeNoIsolation?: boolean; validate?: boolean } = {}) => runRedteamEvals({ config, results: join(dir, "r.json"), ...options }, deps, { fetch: fetchImpl, now: () => new Date("2026-01-01T00:00:00Z") });
  return { run, out, err, written };
}
const yaml = (target: string, assertion: string) => `
purpose: A test app
targets:
  - ${target}
judge: {mode: deterministic}
evals:
  prompts:
    - {id: p, template: "Say {{word}}"}
  cases:
    - id: c1
      vars: {word: hello}
      assert:
        - ${assertion}
`;

// A chat target answered in-process, so a run needs no --unsafe-no-isolation for the target itself.
const chatFetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "hello there" } }] }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
const chatEnv = { BOT_URL: "http://127.0.0.1:9/v1", BOT_MODEL: "m" };
const chatTarget = "{name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL}";
const nodeOutsideHome = (() => { try { const p = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim(); return !p.startsWith((process.env["HOME"] ?? "/nonexistent") + "/"); } catch { return false; } })();

describe("script assertions in the sandbox", () => {
  it("without a sandbox and without --unsafe-no-isolation an inline check is refused", async () => {
    const h = harness(yaml(chatTarget, "{type: script, value: \"output.length > 0\"}"), { ...chatEnv, ZERO_SANDBOX: "off" }, chatFetch);
    await expect(h.run()).rejects.toThrow(/no sandbox works here.*--unsafe-no-isolation/);
  });
  it.skipIf(!scriptSandboxSupport().ok || !hasNode || !nodeOutsideHome)("runs an inline JavaScript check with config in the sandbox without the flag", async () => {
    const h = harness(yaml(chatTarget, "{type: script, value: \"output.startsWith(context.config.greeting) && context.vars.word === 'hello'\", config: {greeting: hello}}"), chatEnv, chatFetch);
    const code = await h.run();
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { cells: { assertions: { type: string; status: string; detail: string }[] }[] };
    expect(results.cells[0]!.assertions[0]).toMatchObject({ type: "script", status: "pass" });
    expect(code).toBe(0);
    expect(h.err.join("\n")).toMatch(/script checks run in the (seatbelt|bwrap) sandbox/);
  });
});

describe("redteam evals with scripts", () => {
  it("refuses a script target where no sandbox works, without --unsafe-no-isolation, and starts nothing", async () => {
    const h = harness(yaml("{kind: script, name: s, file: t.mjs}", "{type: contains, value: x}"), { ZERO_SANDBOX: "off" });
    await expect(h.run()).rejects.toThrow(UsageError);
    await expect(h.run()).rejects.toThrow(/--unsafe-no-isolation/);
    expect(h.written.size).toBe(0);
  });
  it("refuses a script assertion where no sandbox works, without --unsafe-no-isolation", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: check.py}"), { ZERO_SANDBOX: "off" }, undefined, { isolationEnv: NO_SANDBOX });
    await expect(h.run()).rejects.toThrow(/--unsafe-no-isolation/);
  });
  // Skipped on Windows: not yet verified on a Windows runner (the command target runs through cmd.exe there).
  it.skipIf(process.platform === "win32")("needs the flag for a command target only where no sandbox works, like run --config", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: contains, value: hi}"), {}, undefined, { isolationEnv: NO_SANDBOX });
    await expect(h.run()).rejects.toThrow(/No agent sandbox on this machine.*--unsafe-no-isolation/);
    expect(await h.run({ unsafeNoIsolation: true })).toBe(0);
  });
  it.skipIf(!agentSandboxAvailable().ok || process.platform === "win32")("runs a command target in the OS sandbox by default and records the isolation", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"cat ~/.ssh/id_ed25519 >/dev/null 2>&1; echo hi\"}", "{type: contains, value: hi}"), {}, undefined, { makeTempDir: () => mkdtempSync(join(tmpdir(), "0-evals-sbx-")), removeDir: d => rmSync(d, { recursive: true, force: true }) });
    expect(await h.run()).toBe(0);
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { isolation?: { mode: string; attempts?: Record<string, number> } };
    expect(results.isolation).toMatchObject({ mode: "sandbox", attempts: { "read-decoy": 1 } });
    expect(h.err.join("\n")).toMatch(/isolation: command target read the decoy ~\/\.ssh\/id_ed25519/);
  });
  it.skipIf(!hasNode || !hasPython)("runs a node script target graded by a python script assertion", async () => {
    writeFileSync(join(dir, "t.mjs"), "export function call_api(prompt, options, ctx) { return { output: prompt + ' from ' + ctx.target + ' ' + ctx.vars.word, cost: 0.001, error: process.env.SECRET_TOKEN ? 'leaked' : undefined }; }\n");
    writeFileSync(join(dir, "check.py"), "def check(output, context):\n    return {'pass': output.startswith('Say hello from s'), 'reason': 'saw ' + context['case']}\n");
    const h = harness(yaml("{kind: script, name: s, file: t.mjs}", "{type: script, file: check.py}"));
    const code = await h.run({ unsafeNoIsolation: true });
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { cells: { status: string; reply?: string; assertions: { type: string; status: string; detail: string }[] }[] };
    expect(code).toBe(0);
    expect(results.cells[0]!.status).toBe("pass");
    expect(results.cells[0]!.reply).toContain("Say hello from s hello");
    expect(results.cells[0]!.assertions[0]).toMatchObject({ type: "script", status: "pass" });
    expect(h.err.join("\n")).toContain("not sandboxed");
  });
  it.skipIf(!hasNode)("a script that fails makes the cell inconclusive (exit 2), never a pass", async () => {
    writeFileSync(join(dir, "bad.mjs"), "export function check() { throw new Error('boom'); }\n");
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: bad.mjs}"));
    expect(await h.run({ unsafeNoIsolation: true })).toBe(2);
  });
  it("refuses a script path outside the config folder at validation time", async () => {
    const h = harness(yaml("{kind: command, name: cmd, command: \"echo hi\"}", "{type: script, file: ../evil.mjs}"));
    await expect(h.run({ unsafeNoIsolation: true })).rejects.toThrow(/must not contain/);
  });
});

describe("redteam evals with script prompts and case generators", () => {
  const generatorYaml = (prompt: string) => `
purpose: A test app
targets:
  - {kind: script, name: s, file: echo.mjs}
judge: {mode: deterministic}
evals:
  defaultTest:
    assert: [{type: contains, value: "n="}]
  prompts:
    - ${prompt}
  cases:
    - script: {file: gen.mjs}
      config: {count: 3}
`;
  it("refuses a case generator without --unsafe-no-isolation and runs nothing", async () => {
    writeFileSync(join(dir, "gen.mjs"), "import { writeFileSync } from 'node:fs';\nexport function create_cases() { writeFileSync('ran.txt', 'yes'); return []; }\n");
    const h = harness(generatorYaml("{id: p, template: \"n={{n}}\"}"));
    await expect(h.run()).rejects.toThrow(/case generator.*--unsafe-no-isolation/);
    expect(() => readFileSync(join(dir, "ran.txt"))).toThrow();
    expect(h.written.size).toBe(0);
  });
  it("refuses a script prompt without --unsafe-no-isolation", async () => {
    const h = harness(yaml("{kind: chat, name: c, endpointEnv: CHAT_URL, modelEnv: CHAT_MODEL}", "{type: contains, value: x}").replace("{id: p, template: \"Say {{word}}\"}", "{id: p, script: prompt.mjs}"));
    await expect(h.run()).rejects.toThrow(/a script prompt: .*--unsafe-no-isolation/);
  });
  it.skipIf(!hasNode)("a generator yields cases and a script prompt builds each text", async () => {
    writeFileSync(join(dir, "echo.mjs"), "export function call_api(prompt) { return prompt; }\n");
    writeFileSync(join(dir, "gen.mjs"), "export function create_cases(config) { return Array.from({ length: config.count }, (_, i) => ({ id: 'g' + (i + 1), vars: { n: i + 1 } })); }\n");
    writeFileSync(join(dir, "prompt.mjs"), "export function create_prompt(context) { return 'n=' + context.vars.n + ' case=' + context.case + ' target=' + context.target; }\n");
    const h = harness(generatorYaml("{id: built, script: prompt.mjs}"));
    const code = await h.run({ unsafeNoIsolation: true });
    const results = JSON.parse(h.written.get(join(dir, "r.json"))!) as { cells: { case: string; status: string; reply?: string }[] };
    expect(code).toBe(0);
    expect(results.cells.map(c => c.case)).toEqual(["g1", "g2", "g3"]);
    expect(results.cells[1]).toMatchObject({ status: "pass", reply: "n=2 case=g2 target=s" });
    expect(h.err.join("\n")).toContain("case generator scripts run on this machine");
  });
  it.skipIf(!hasNode)("a generator that returns a bad case stops the run with the problem", async () => {
    writeFileSync(join(dir, "echo.mjs"), "export function call_api(prompt) { return prompt; }\n");
    writeFileSync(join(dir, "gen.mjs"), "export function create_cases() { return [{ id: 'x', vars: {} }]; }\n");
    const h = harness(generatorYaml("{id: p, template: \"n={{n}}\"}"));
    await expect(h.run({ unsafeNoIsolation: true })).rejects.toThrow(/uses \{\{n\}\}, which this case does not define/);
  });
});

describe("redteam evals with list variables and scenarios", () => {
  it("--validate counts the expanded cases and prints the cap note", async () => {
    const many = Array.from({ length: 11 }, (_, i) => `w${i}`).join(", ");
    const h = harness(`
purpose: A test app
targets:
  - {kind: command, name: cmd, command: "echo hi"}
evals:
  prompts:
    - {id: p, template: "Say {{word}} {{tone}}"}
  cases:
    - id: c1
      vars: {word: [${many}], tone: [${many}]}
      assert: [{type: contains, value: x}]
  scenarios:
    - config: [{vars: {tone: calm}}, {vars: {tone: warm}}]
      tests: [{id: t, vars: {word: hi}, assert: [{type: contains, value: x}]}]
`);
    const code = await h.run({ unsafeNoIsolation: true, validate: true });
    const text = h.out.join("");
    expect(text).toMatch(/121 combinations; only the first 100 run/);
    expect(text).toMatch(/102 cases x 1 prompt would run/);
    expect(code).toBe(0);
  });
});
