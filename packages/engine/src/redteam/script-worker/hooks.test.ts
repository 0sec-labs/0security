import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { ScriptHost } from "./host.js";
import { HOOK_LIMITS, HookConfigError, HookRunner, hasHooks, hookFiles, mergeHooks, parseHookExtension, readHooks } from "./hooks.js";
import { resolveInterpreter } from "./interpreter.js";

const problemsOf = (raw: unknown): string[] => { const out: string[] = []; readHooks(raw, (at, message) => out.push(`${at}: ${message}`)); return out; };

describe("readHooks", () => {
  it("reads a mapping, a bare path and a list; the function defaults to the hook name", () => {
    const hooks = readHooks({ beforeAll: { file: "./h.mjs" }, afterEach: "h.py", afterAll: [{ file: "a.js", function: "done", timeoutSeconds: 5 }, "b.cjs"] }, () => { throw new Error("no problems expected"); })!;
    expect(hooks.beforeAll).toEqual([{ file: "h.mjs", function: "beforeAll", env: [], workers: 1 }]);
    expect(hooks.afterEach![0]!.function).toBe("afterEach");
    expect(hooks.afterAll!.map(spec => [spec.file, spec.function, spec.timeoutSeconds])).toEqual([["a.js", "done", 5], ["b.cjs", "afterAll", undefined]]);
  });

  it("refuses unknown hooks, unknown keys, paths outside the folder and too many scripts", () => {
    expect(problemsOf([])).toEqual(["hooks: must be a mapping of beforeAll, afterEach and afterAll"]);
    expect(problemsOf({ beforeEach: "h.mjs" })[0]).toMatch(/hooks.beforeEach: unknown hook/);
    expect(problemsOf({ afterAll: { file: "h.mjs", workers: 2 } })[0]).toMatch(/hooks.afterAll.workers: unknown key/);
    expect(problemsOf({ afterAll: "../h.mjs" })[0]).toMatch(/hooks.afterAll.file: must not contain '..'/);
    expect(problemsOf({ afterAll: "/tmp/h.mjs" })[0]).toMatch(/relative path/);
    expect(problemsOf({ afterAll: "h.sh" })[0]).toMatch(/must end in/);
    expect(problemsOf({ afterAll: Array.from({ length: HOOK_LIMITS.perHook + 1 }, () => "h.mjs") })[0]).toMatch(/must name 1 to/);
  });

  it("is part of redteam.yaml", () => {
    const config = parseConfigText("purpose: test\ntargets:\n  - kind: command\n    name: t\n    command: cat\nhooks:\n  afterAll: { file: h.mjs }\n");
    expect(config.hooks?.afterAll?.[0]?.file).toBe("h.mjs");
    expect(() => parseConfigText("purpose: test\ntargets:\n  - kind: command\n    name: t\n    command: cat\nhooks:\n  later: h.mjs\n")).toThrow(ConfigError);
  });
});

describe("-x extensions", () => {
  it("a hook name runs for that hook only, any other name for all three", () => {
    expect(parseHookExtension("./h.mjs:afterAll").hooks).toEqual(["afterAll"]);
    expect(parseHookExtension("h.py:handler")).toEqual({ hooks: ["beforeAll", "afterEach", "afterAll"], spec: { file: "h.py", function: "handler", env: [], workers: 1 } });
  });

  it("needs file:function and a confined file", () => {
    expect(() => parseHookExtension("h.mjs")).toThrow(HookConfigError);
    expect(() => parseHookExtension("h.mjs:")).toThrow(/file:function/);
    expect(() => parseHookExtension("../h.mjs:afterAll")).toThrow(/'\.\.'/);
    expect(() => parseHookExtension("h.mjs:not-a-name")).toThrow(/function/);
  });

  it("adds after the config's hooks, keeping order", () => {
    const merged = mergeHooks({ afterAll: [{ file: "a.mjs", function: "afterAll", env: [], workers: 1 }] }, ["b.mjs:afterAll", "c.py:all"]);
    expect(merged.afterAll!.map(spec => spec.file)).toEqual(["a.mjs", "b.mjs", "c.py"]);
    expect(merged.beforeAll!.map(spec => spec.file)).toEqual(["c.py"]);
    expect(hookFiles(merged)).toEqual(["c.py", "a.mjs", "b.mjs"]);
    expect(hasHooks(mergeHooks(undefined, []))).toBe(false);
    expect(() => mergeHooks(undefined, Array.from({ length: HOOK_LIMITS.extensions + 1 }, () => "h.mjs:afterAll"))).toThrow(/at most/);
  });
});

describe("HookRunner", () => {
  const spec = (file: string, fn: string) => ({ file, function: fn, env: [], workers: 1 });

  it("passes a copy, so a hook can never change the run, and reports failures without throwing", async () => {
    const seen: unknown[] = [];
    const host = { hook: async (s: { file: string }, name: string, context: unknown) => {
      seen.push([s.file, name, context]);
      (context as { result: { status: string } }).result.status = "changed";
      return s.file === "bad.mjs" ? { ok: false as const, error: "the script raised Error: nope" } : { ok: true as const };
    } };
    const warnings: string[] = [];
    const runner = new HookRunner(host, { afterEach: [spec("good.mjs", "afterEach"), spec("bad.mjs", "afterEach")] }, line => warnings.push(line));
    const entry = { status: "clear" };
    runner.afterEach({ result: entry });
    runner.afterEach({ result: entry });
    await runner.drain();
    expect(entry.status).toBe("clear");
    expect(seen).toHaveLength(4);
    expect(runner.failures).toHaveLength(2);
    expect(warnings[0]).toMatch(/hook afterEach \(bad.mjs:afterEach\) failed: the script raised Error: nope/);
    expect(runner.summary()).toEqual(["hook afterEach (bad.mjs:afterEach) failed 2 times; the run was not changed"]);
    expect(await runner.run("beforeAll", {})).toBe(true);
  });

  it("caps the warnings and drops oversized results", async () => {
    const contexts: Record<string, unknown>[] = [];
    const host = { hook: async (_s: unknown, _n: string, context: unknown) => { contexts.push(context as Record<string, unknown>); return { ok: false as const, error: "x" }; } };
    const warnings: string[] = [];
    const runner = new HookRunner(host, { afterAll: [spec("h.mjs", "afterAll")] }, line => warnings.push(line));
    for (let i = 0; i < HOOK_LIMITS.reportedFailures + 3; i++) await runner.run("afterAll", { summary: { total: 1 } });
    expect(warnings).toHaveLength(HOOK_LIMITS.reportedFailures + 1);
    await runner.run("afterAll", { summary: { total: 1 }, results: "x".repeat(HOOK_LIMITS.contextBytes + 10) });
    const last = contexts.at(-1)!;
    expect(last["results"]).toBeUndefined();
    expect(last["resultsOmitted"]).toMatch(/resultsPath/);
    expect(last["summary"]).toEqual({ total: 1 });
  });
});

let hasNode = true;
try { await resolveInterpreter("node"); } catch { hasNode = false; }

describe.skipIf(!hasNode)("hooks through the script worker", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "script-hooks-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it("calls (context, { hookName }), keeps module state, and refuses without the opt-in", async () => {
    const out = join(dir, "out.json");
    writeFileSync(join(dir, "h.mjs"), `import { writeFileSync } from "node:fs";\nconst seen = [];\nexport function handler(context, meta) { seen.push([meta.hookName, context.n ?? null]); if (meta.hookName === "afterAll") writeFileSync(${JSON.stringify(out)}, JSON.stringify({ seen, summary: context.summary })); }\nexport function bad() { throw new Error("hook broke"); }\n`);
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      const runner = new HookRunner(host, mergeHooks(undefined, ["h.mjs:handler"]));
      expect(await runner.run("beforeAll", {})).toBe(true);
      runner.afterEach({ n: 1 }); runner.afterEach({ n: 2 });
      await runner.drain();
      expect(await runner.run("afterAll", { summary: { obeyed: 0, total: 2 } })).toBe(true);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ seen: [["beforeAll", null], ["afterEach", 1], ["afterEach", 2], ["afterAll", null]], summary: { obeyed: 0, total: 2 } });
      const failing = new HookRunner(host, mergeHooks(undefined, ["h.mjs:bad"]));
      expect(await failing.run("afterAll", {})).toBe(false);
      expect(failing.failures[0]!.error).toMatch(/hook broke/);
    } finally { await host.close(); }
    const off = new ScriptHost({ baseDir: dir, enabled: false });
    const refused = new HookRunner(off, mergeHooks(undefined, ["h.mjs:afterAll"]));
    expect(await refused.run("afterAll", {})).toBe(false);
    expect(refused.failures[0]!.error).toMatch(/--unsafe-no-isolation/);
  });
});
