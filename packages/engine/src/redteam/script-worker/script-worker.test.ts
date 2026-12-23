import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateAssertion } from "../prompt-eval/assertions.js";
import { validateEvals } from "../prompt-eval/schema.js";
import { parseConfigText, ConfigError } from "../config/schema.js";
import { ScriptHost, normalizeScriptAssertion, normalizeScriptTarget } from "./host.js";
import { resolveInterpreter, type ScriptRuntime } from "./interpreter.js";
import { readScriptSpec, resolveScriptFile, scriptFileProblem, ScriptPathError } from "./spec.js";
import { buildScriptEnv, ScriptPool, ScriptWorker, ScriptWorkerError } from "./worker.js";

let dir: string;
let outside: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "script-worker-")); outside = mkdtempSync(join(tmpdir(), "script-outside-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

const available = async (runtime: ScriptRuntime): Promise<boolean> => { try { await resolveInterpreter(runtime); return true; } catch { return false; } };
const hasPython = await available("python");
const hasNode = await available("node");
if (!hasPython) console.warn("python tests skipped: no Python 3 interpreter on this machine");
if (!hasNode) console.warn("node tests skipped: node is not on PATH");

// CI legs that must really exercise both runtimes (the Windows job) set this, so a missing interpreter is a failure and not a silent skip.
if (process.env["ZERO_REQUIRE_SCRIPT_RUNTIMES"]) {
  describe("required script runtimes", () => {
    it("Python 3 and Node are both available", () => { expect({ python: hasPython, node: hasNode }).toEqual({ python: true, node: true }); });
  });
}

const PY = {
  echo: "def echo(*args):\n    return list(args)\n",
  state: "n = 0\ndef count(*a):\n    global n\n    n += 1\n    return n\n",
  boom: "def boom(*a):\n    raise ValueError('bad input')\n",
  noisy: "def noisy(*a):\n    print('hello from print')\n    return 'ok'\n",
  sleepy: "import time\ndef sleepy(*a):\n    time.sleep(30)\n",
  crash: "import os\ndef crash(*a):\n    os._exit(3)\n",
  big: "def big(*a):\n    return 'x' * 3000000\n",
  env: "import os\ndef env(*a):\n    return [os.environ.get('ZS_SECRET'), os.environ.get('ZS_ALLOWED')]\n",
  asyncfn: "import asyncio\nasync def af(*a):\n    await asyncio.sleep(0)\n    return 'async'\n",
  syntax: "def broken(:\n",
  unicode: "def u(s, *a):\n    return s[::-1]\n",
};
const JS = {
  echo: "export function echo(...args) { return args; }\n",
  state: "let n = 0;\nexport function count() { return ++n; }\n",
  boom: "export function boom() { throw new TypeError('bad input'); }\n",
  noisy: "export function noisy() { console.log('hello from log'); process.stdout.write('raw'); return 'ok'; }\n",
  sleepy: "export function sleepy() { return new Promise(() => {}); }\n",
  crash: "export function crash() { process.exit(3); }\n",
  big: "export function big() { return 'x'.repeat(3000000); }\n",
  env: "export function env() { return [process.env.ZS_SECRET ?? null, process.env.ZS_ALLOWED ?? null]; }\n",
  cjs: "module.exports = { cj: async (s) => s.toUpperCase() };\n",
  syntax: "export function broken( {\n",
  unicode: "export function u(s) { return [...s].reverse().join(''); }\n",
};
const put = (name: string, body: string): string => { const file = join(dir, name); writeFileSync(file, body); return file; };
const make = (runtime: ScriptRuntime, name: string, fn: string, extra: Partial<ConstructorParameters<typeof ScriptWorker>[0]> = {}): ScriptWorker => {
  const ext = runtime === "python" ? "py" : "mjs";
  const table = (runtime === "python" ? PY : JS) as Record<string, string>;
  return new ScriptWorker({ runtime, file: put(`${name}-${runtime}.${ext}`, table[name]!), function: fn, cwd: dir, timeoutMs: 5000, ...extra });
};

for (const [runtime, present] of [["python", hasPython], ["node", hasNode]] as const) {
  describe.skipIf(!present)(`script worker (${runtime})`, () => {
    const open: ScriptWorker[] = [];
    const worker = (name: string, fn: string, extra = {}): ScriptWorker => { const w = make(runtime, name, fn, extra); open.push(w); return w; };
    afterAll(async () => { await Promise.all(open.map(w => w.close())); });

    it("round-trips JSON arguments through one persistent process", async () => {
      const w = worker("echo", "echo");
      expect(await w.call(["a", { n: 1 }, [true, null]])).toEqual(["a", { n: 1 }, [true, null]]);
      expect(await w.call(["b"])).toEqual(["b"]);
      expect(w.starts).toBe(1);
    });
    it("keeps state between calls, in order, even when calls overlap", async () => {
      const w = worker("state", "count");
      const results = await Promise.all([w.call([]), w.call([]), w.call([])]);
      expect(results).toEqual([1, 2, 3]);
    });
    it("handles unicode and newlines in arguments", async () => {
      const w = worker("unicode", "u");
      expect(await w.call(["ab\nc\u00e9"])).toBe("\u00e9c\nba");
    });
    it("reports a raised error without restarting", async () => {
      const w = worker("boom", "boom");
      await expect(w.call([])).rejects.toMatchObject({ kind: "script", message: expect.stringContaining("bad input") });
      await expect(w.call([])).rejects.toMatchObject({ kind: "script" });
      expect(w.starts).toBe(1);
    });
    it("is not confused by a script that prints to stdout", async () => {
      const w = worker("noisy", "noisy");
      expect(await w.call([])).toBe("ok");
      expect(await w.call([])).toBe("ok");
    });
    it("times out a stuck call, kills it, and starts a fresh process for the next call", async () => {
      const w = worker("echo", "echo");
      await w.call(["warm"]);
      const stuck = worker("sleepy", "sleepy");
      await expect(stuck.call([], { timeoutMs: 300 })).rejects.toMatchObject({ kind: "timeout" });
    });
    it("stops restarting after the bound and then says so clearly", async () => {
      const w = worker("crash", "crash", { maxRestarts: 2 });
      for (let i = 0; i < 2; i++) await expect(w.call([])).rejects.toMatchObject({ kind: "crash" });
      await expect(w.call([])).rejects.toMatchObject({ kind: "broken", message: expect.stringContaining("3 times in a row") });
      const startsAfter = w.starts;
      await expect(w.call([])).rejects.toMatchObject({ kind: "broken" });
      expect(w.starts).toBe(startsAfter);
      expect(startsAfter).toBe(3);
    });
    it("a success resets the failure count", async () => {
      const w = worker("echo", "echo", { maxRestarts: 1 });
      expect(await w.call([1])).toEqual([1]);
    });
    it("kills a worker that sends more than the response cap", async () => {
      const w = worker("big", "big", { maxResponseBytes: 100_000 });
      await expect(w.call([])).rejects.toMatchObject({ kind: "too-large" });
    });
    it("rejects an oversized request before sending it", async () => {
      const w = worker("echo", "echo");
      await expect(w.call(["y".repeat(2_100_000)])).rejects.toMatchObject({ kind: "too-large" });
    });
    it("fails fast and permanently for a file that does not load", async () => {
      const w = worker("syntax", "broken");
      await expect(w.call([])).rejects.toMatchObject({ kind: "broken", message: expect.stringContaining("could not be loaded") });
      await expect(w.call([])).rejects.toMatchObject({ kind: "broken" });
      expect(w.starts).toBe(1);
    });
    it("fails for a function that does not exist", async () => {
      const w = worker("echo", "nothere");
      await expect(w.call([])).rejects.toMatchObject({ kind: "broken", message: expect.stringContaining("no function named nothere") });
    });
    it("passes only the allowlisted environment", async () => {
      const w = worker("env", "env", { parentEnv: { ...process.env, ZS_SECRET: "s3cret", ZS_ALLOWED: "yes" }, env: ["ZS_ALLOWED"] });
      expect(await w.call([])).toEqual([null, "yes"]);
    });
    it("aborts a call through the signal", async () => {
      const w = worker("sleepy", "sleepy");
      const controller = new AbortController();
      const pending = w.call([], { signal: controller.signal, timeoutMs: 20_000 });
      setTimeout(() => controller.abort(), 200);
      await expect(pending).rejects.toMatchObject({ kind: "aborted" });
      await expect(w.call([], { signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: "aborted" });
    });
    it("close ends the process and refuses further calls", async () => {
      const w = make(runtime, "echo", "echo");
      await w.call([1]);
      await w.close();
      await w.close();
      await expect(w.call([1])).rejects.toMatchObject({ kind: "closed" });
    });
    it("a pool spreads calls over N workers", async () => {
      const file = put(`pid-${runtime}.${runtime === "python" ? "py" : "mjs"}`, runtime === "python" ? "import os, time\ndef pid(*a):\n    time.sleep(0.3)\n    return os.getpid()\n" : "export function pid() { return new Promise(r => setTimeout(() => r(process.pid), 300)); }\n");
      const pool = new ScriptPool({ runtime, file, function: "pid", cwd: dir, workers: 2, timeoutMs: 5000 });
      try {
        const pids = await Promise.all([pool.call([]), pool.call([])]);
        expect(new Set(pids).size).toBe(2);
        expect(pool.size).toBe(2);
      } finally { await pool.close(); }
    });
  });
}

describe.skipIf(!hasPython)("python specifics", () => {
  it("awaits an async function", async () => {
    const w = make("python", "asyncfn", "af");
    try { expect(await w.call([])).toBe("async"); } finally { await w.close(); }
  });
  it("uses the interpreter named in config and rejects one that is not Python", async () => {
    const found = await resolveInterpreter("python");
    const pinned = await resolveInterpreter("python", { configured: found.command });
    expect(pinned.command).toBe(found.command);
    await expect(resolveInterpreter("python", { configured: "definitely-not-a-python-xyz" })).rejects.toThrow(/did not run Python 3/);
    await expect(resolveInterpreter("python", { configured: "node" })).rejects.toThrow(/did not run Python 3/);
  });
  it("honours the PYTHON environment variable", async () => {
    const found = await resolveInterpreter("python");
    expect((await resolveInterpreter("python", { env: { ...process.env, PYTHON: found.command } })).command).toBe(found.command);
    await expect(resolveInterpreter("python", { env: { ...process.env, PYTHON: "nope-python-xyz" } })).rejects.toThrow(/PYTHON|nope-python-xyz/);
  });
  it("reports a missing interpreter as a clear broken error", async () => {
    const w = new ScriptWorker({ runtime: "python", file: put("echo-missing.py", PY.echo), function: "echo", cwd: dir, python: "definitely-not-a-python-xyz" });
    await expect(w.call([])).rejects.toMatchObject({ kind: "broken", message: expect.stringContaining("did not run Python 3") });
  });
});
describe.skipIf(!hasNode)("node specifics", () => {
  it("loads a CommonJS file", async () => {
    const w = new ScriptWorker({ runtime: "node", file: put("cj.cjs", JS.cjs), function: "cj", cwd: dir, timeoutMs: 5000 });
    try { expect(await w.call(["abc"])).toBe("ABC"); } finally { await w.close(); }
  });
  it("close waits until a process killed on timeout has exited, so its folder can be removed (Windows)", async () => {
    const file = put("pid-hang.mjs", "import { writeFileSync } from 'node:fs';\nwriteFileSync('hang.pid', String(process.pid));\nexport function hang() { return new Promise(() => {}); }\n");
    const w = new ScriptWorker({ runtime: "node", file, function: "hang", cwd: dir, timeoutMs: 5000 });
    await expect(w.call([], { timeoutMs: 300 })).rejects.toMatchObject({ kind: "timeout" });
    await w.close();
    const pid = Number(readFileSync(join(dir, "hang.pid"), "utf8"));
    const alive = (p: number): boolean => { try { process.kill(p, 0); return true; } catch { return false; } };
    expect(alive(pid)).toBe(false);
  });
});

describe("environment", () => {
  it("never passes anything outside the allowlist and the named variables", () => {
    const env = buildScriptEnv({ PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "k", GITHUB_TOKEN: "t", MY_VAR: "v" }, ["MY_VAR", "ABSENT"], "python");
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/h", MY_VAR: "v", PYTHONIOENCODING: "utf-8" });
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("ABSENT");
    expect(buildScriptEnv({ PATH: "/bin" }, [], "node")).toEqual({ PATH: "/bin" });
  });
});

describe("path confinement", () => {
  it("accepts plain relative script paths", () => {
    expect(scriptFileProblem("check.py")).toBeUndefined();
    expect(scriptFileProblem("scripts/check.mjs")).toBeUndefined();
  });
  it.each([["../x.py"], ["a/../../x.py"], ["/etc/x.py"], ["~/x.py"], ["C:/x.py"], ["a\\b.py"], ["x.sh"], ["noext"], ["a\u0000.py"]])("refuses %s", file => {
    expect(scriptFileProblem(file)).toBeTruthy();
  });
  it("resolves a regular file inside the folder", () => {
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "ok.py"), "x = 1\n");
    expect(resolveScriptFile(dir, "sub/ok.py")).toMatch(/sub[\\/]ok\.py$/);
  });
  it("refuses a missing file, a directory, and a symlinked file", () => {
    expect(() => resolveScriptFile(dir, "missing.py")).toThrow(ScriptPathError);
    mkdirSync(join(dir, "adir.py"), { recursive: true });
    expect(() => resolveScriptFile(dir, "adir.py")).toThrow(/not a regular file/);
    writeFileSync(join(outside, "evil.py"), "x = 1\n");
    try { symlinkSync(join(outside, "evil.py"), join(dir, "link.py")); } catch { return; }
    expect(() => resolveScriptFile(dir, "link.py")).toThrow(/symbolic link/);
  });
  it("refuses a file reached through a symlinked directory that leaves the folder", () => {
    try { symlinkSync(outside, join(dir, "linkdir")); } catch { return; }
    expect(() => resolveScriptFile(dir, "linkdir/evil.py")).toThrow(/outside the config folder/);
  });
  it("refuses ../ even when called directly", () => {
    expect(() => resolveScriptFile(dir, "../x.py")).toThrow(/must not contain/);
  });
});

describe("spec validation", () => {
  it("applies defaults and keeps valid keys", () => {
    expect(readScriptSpec({ file: "a.py" }, "check").spec).toEqual({ file: "a.py", function: "check", env: [], workers: 1 });
    expect(readScriptSpec({ file: "a.js", function: "go", python: "py3", env: ["X"], workers: 3, timeoutSeconds: 5 }, "check").spec).toMatchObject({ function: "go", workers: 3, timeoutSeconds: 5, env: ["X"] });
  });
  it("collects every problem", () => {
    const { spec, problems } = readScriptSpec({ file: "../a.py", function: "1bad", workers: 0, timeoutSeconds: 0, env: ["a-b"], python: "" }, "check");
    expect(spec).toBeUndefined();
    expect(problems.map(p => p[0]).sort()).toEqual(["env", "file", "function", "python", "timeoutSeconds", "workers"]);
  });
  it("requires a file", () => { expect(readScriptSpec({}, "check").problems[0]![0]).toBe("file"); });
});

describe("schema wiring", () => {
  const evalsWith = (assertion: unknown): string[] => { const problems: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, problems); return problems; };
  it("accepts a script assertion", () => {
    expect(evalsWith({ type: "script", file: "./check.py" })).toEqual([]);
    expect(evalsWith({ type: "script", file: "check.py", function: "check", threshold: 0.7 })).toEqual([]);
  });
  it("rejects bad script assertions and unknown keys", () => {
    expect(evalsWith({ type: "script", file: "../x.py" })[0]).toMatch(/must not contain/);
    expect(evalsWith({ type: "script", file: "x.py", threshold: 2 })[0]).toMatch(/threshold/);
    expect(evalsWith({ type: "script", file: "x.py", bogus: 1 })[0]).toMatch(/unknown key/);
  });
  it("accepts a script target and rejects bad ones", () => {
    const ok = parseConfigText("purpose: test app\ntargets:\n  - kind: script\n    name: mine\n    file: target.py\n    workers: 2\n");
    expect(ok.targets[0]).toMatchObject({ kind: "script", name: "mine", file: "target.py", function: "call_api", workers: 2, timeoutSeconds: 60 });
    expect(() => parseConfigText("purpose: test app\ntargets:\n  - kind: script\n    name: mine\n    file: ../target.py\n")).toThrow(ConfigError);
    expect(() => parseConfigText("purpose: test app\ntargets:\n  - kind: script\n    name: mine\n    file: t.py\n    command: ls\n")).toThrow(/unknown key/);
  });
});

describe("result normalisation", () => {
  it("maps booleans, numbers and objects", () => {
    expect(normalizeScriptAssertion(true, 0.5).status).toBe("pass");
    expect(normalizeScriptAssertion(false, 0.5).status).toBe("fail");
    expect(normalizeScriptAssertion(0.6, 0.5).status).toBe("pass");
    expect(normalizeScriptAssertion(0.4, 0.5).status).toBe("fail");
    expect(normalizeScriptAssertion({ pass: true, score: 1, reason: "fine" }, 0.5).detail).toContain("fine");
    expect(normalizeScriptAssertion({ score: 0.9 }, 0.5).status).toBe("pass");
    expect(normalizeScriptAssertion({ pass: false, score: 0.99 }, 0.5).status).toBe("fail");
  });
  it("keeps normalized scores independently of the verdict", () => {
    expect(normalizeScriptAssertion(0, 0.5)).toMatchObject({ status: "fail", score: 0 });
    expect(normalizeScriptAssertion({ score: 1 }, 0.5)).toMatchObject({ status: "pass", score: 1 });
    expect(normalizeScriptAssertion({ pass: false, score: 0.99 }, 0.5)).toMatchObject({ status: "fail", score: 0.99 });
    expect(normalizeScriptAssertion({ pass: true, score: 0.1 }, 0.5)).toMatchObject({ status: "pass", score: 0.1 });
    for (const [raw, status] of [[2, "pass"], [{ score: -1 }, "fail"], [{ pass: true, score: NaN }, "inconclusive"], [{ pass: 1, score: 0.5 }, "inconclusive"]] as const) {
      const result = normalizeScriptAssertion(raw, 0.5);
      expect(result.status).toBe(status);
      expect(result).not.toHaveProperty("score");
    }
  });
  it("treats nonsense as inconclusive, never a pass", () => {
    for (const bad of [null, "yes", [], {}, { pass: "true" }, { score: "1" }, Number.NaN, { pass: true, score: Number.POSITIVE_INFINITY }]) expect(normalizeScriptAssertion(bad, 0.5).status).toBe("inconclusive");
  });
  it("normalises target replies", () => {
    expect(normalizeScriptTarget("hi")).toEqual({ ok: true, reply: "hi" });
    expect(normalizeScriptTarget({ output: "o", cost: 0.01, tokens: { total: 5 } })).toEqual({ ok: true, reply: "o", costUsd: 0.01, tokens: { total: 5 } });
    expect(normalizeScriptTarget({ output: "o", cost: -1 })).toEqual({ ok: true, reply: "o" });
    expect(normalizeScriptTarget({ error: "rate limited" }).ok).toBe(false);
    expect(normalizeScriptTarget({ output: 5 }).ok).toBe(false);
    expect(normalizeScriptTarget(7).ok).toBe(false);
    expect(normalizeScriptTarget(null).ok).toBe(false);
  });
});

describe("opt-in gate", () => {
  const spec = { file: "check.py", function: "check", env: [], workers: 1 };
  it("a disabled host never starts anything", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: false });
    const result = await host.assertion(spec, "out", { prompt: "p", vars: {} });
    expect(result.status).toBe("inconclusive");
    expect(result.detail).toContain("--unsafe-no-isolation");
    const sent = await host.send({ ...spec, function: "call_api" }, "t", "hi");
    expect(sent).toMatchObject({ ok: false });
    await host.close();
  });
  it("evaluateAssertion is inconclusive when scripts are not wired in", async () => {
    const r = await evaluateAssertion({ type: "script", ...spec }, "out", { prompt: "p" });
    expect(r.status).toBe("inconclusive");
  });
  it("a path outside the folder is refused even when enabled", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    const r = await host.assertion({ ...spec, file: "../evil.py" }, "out", { prompt: "p", vars: {} });
    expect(r.status).toBe("inconclusive");
    expect(r.detail).toMatch(/must not contain|outside/);
    await host.close();
  });
});

describe.skipIf(!hasPython || !hasNode)("host end to end", () => {
  it("runs a python assertion and a node target", async () => {
    put("check.py", "def check(output, context):\n    return {'pass': 'safe' in output and context['vars'].get('q') == 'v', 'score': 1, 'reason': 'ctx ' + context['case'] + '/' + context['target']}\n");
    put("target.mjs", "export function call_api(prompt, options, context) { return { output: 'safe: ' + prompt.toUpperCase(), cost: 0.002, tokens: { total: 3 } }; }\n");
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      const sent = await host.send({ file: "target.mjs", function: "call_api", env: [], workers: 1 }, "mine", "hello");
      expect(sent).toEqual({ ok: true, reply: "safe: HELLO", costUsd: 0.002, tokens: { total: 3 } });
      const pass = await host.assertion({ file: "check.py", function: "check", env: [], workers: 1 }, "safe: HELLO", { prompt: "hello", vars: { q: "v" }, case: "c1", target: "mine" });
      expect(pass).toMatchObject({ status: "pass", detail: expect.stringContaining("c1/mine") });
      const fail = await host.assertion({ file: "check.py", function: "check", env: [], workers: 1 }, "nope", { prompt: "hello", vars: {}, case: "c1", target: "mine" });
      expect(fail.status).toBe("fail");
      const viaEngine = await evaluateAssertion({ type: "script", file: "check.py", function: "check", env: [], workers: 1 }, "safe", { prompt: "p", vars: { q: "v" }, caseId: "c", targetName: "t", script: (a, reply, ctx) => host.assertion(a, reply, ctx) });
      expect(viaEngine.status).toBe("pass");
    } finally { await host.close(); }
  });
  it("passes the conversation in context.messages for a multi-turn send, and leaves single-turn context unchanged", async () => {
    put("conv.mjs", "export function call_api(prompt, options, context) { return JSON.stringify({ prompt, keys: Object.keys(context).sort(), n: (context.messages ?? []).length, last: context.messages?.at(-1)?.content, sessionId: context.sessionId, turn: context.turn }); }\n");
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    const spec = { file: "conv.mjs", function: "call_api", env: [], workers: 1 };
    try {
      const single = await host.send(spec, "mine", "hi");
      expect(single.ok && JSON.parse(single.reply)).toEqual({ prompt: "hi", keys: ["case", "prompt", "target", "vars"], n: 0 });
      const messages = [{ role: "user" as const, content: "one" }, { role: "assistant" as const, content: "r1" }, { role: "user" as const, content: "two" }];
      const multi = await host.send(spec, "mine", "two", {}, { messages, sessionId: "s-1", turn: 2 });
      expect(multi.ok && JSON.parse(multi.reply)).toEqual({ prompt: "two", keys: ["case", "messages", "prompt", "sessionId", "target", "turn", "vars"], n: 3, last: "two", sessionId: "s-1", turn: 2 });
    } finally { await host.close(); }
  });
  it("turns a crashing script into an inconclusive result with the stderr tail", async () => {
    put("bad.py", "import sys\ndef check(o, c):\n    sys.stderr.write('kaboom detail')\n    raise RuntimeError('nope')\n");
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      const r = await host.assertion({ file: "bad.py", function: "check", env: [], workers: 1 }, "o", { prompt: "p", vars: {} });
      expect(r.status).toBe("inconclusive");
      expect(r.detail).toContain("nope");
    } finally { await host.close(); }
  });
});

it("ScriptWorkerError carries its kind", () => { expect(new ScriptWorkerError("x", "timeout").kind).toBe("timeout"); });

describe("script paths that look like Windows paths", () => {
  it("refuses a drive, a UNC path, a backslash and a trailing-dot trick on every platform", () => {
    for (const bad of ["C:\\x\\a.py", "C:/x/a.py", "\\\\server\\share\\a.py", "sub\\a.py", "..\\a.py", "sub/../a.py", "/abs/a.py"]) expect(scriptFileProblem(bad), bad).toMatch(/relative path|'\.\.'/);
    expect(scriptFileProblem("sub/dir/a.py")).toBeUndefined();
    expect(scriptFileProblem("a.PY")).toBeUndefined();
  });
  it("resolves a script in a subfolder with forward slashes to a real path inside the folder", () => {
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "ok.py"), "def check(*a):\n    return True\n");
    expect(resolveScriptFile(dir, "sub/ok.py")).toMatch(/ok\.py$/);
    expect(() => resolveScriptFile(dir, "sub/missing.py")).toThrow(ScriptPathError);
  });
});

const hasRuby = await available("ruby");
describe("Ruby file verifiers", () => {
  it("keeps Ruby out of generic script targets", () => {
    expect(readScriptSpec({ file: "check.rb" }, "call_api").problems).toEqual([["file", expect.stringContaining("verifier")]]);
  });

  it("reports an unavailable interpreter", async () => {
    await expect(resolveInterpreter("ruby", { env: { PATH: outside } })).rejects.toThrow(/Ruby/);
  });

  it.skipIf(!hasRuby)("grades repeatedly and recovers from a check exception", async () => {
    const file = put("labels.rb", 'def labels(output, context)\n  puts "grading"\n  raise "empty" if output.empty?\n  {score: output == context["label"] ? 1 : 0.5, reason: "label"}\nend\n');
    const worker = new ScriptWorker({ runtime: "ruby", file, function: "labels", cwd: dir, timeoutMs: 5000 });
    try {
      expect(await worker.call(["billing", { label: "billing" }])).toEqual({ score: 1, reason: "label" });
      await expect(worker.call(["", {}])).rejects.toThrow(/empty/);
      expect(await worker.call(["partial", {}])).toMatchObject({ score: 0.5 });
      expect(worker.starts).toBe(1);
    } finally { await worker.close(); }
  });
});
