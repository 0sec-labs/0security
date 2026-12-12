import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateEvals } from "../prompt-eval/schema.js";
import type { SandboxStatus } from "../../sandbox/backend.js";
import { ScriptHost } from "./host.js";
import { inlineSource, InlineScripts } from "./inline.js";
import { resolveInterpreter } from "./interpreter.js";
import { sandboxLauncher, scriptSandboxSupport } from "./sandbox.js";
import { readScriptCheck, type ScriptCheckSpec } from "./spec.js";

let dir: string;
beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "script-inline-"))); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const home = realpathSync(homedir());
const outsideHome = (p: string): boolean => { try { return !realpathSync(p).startsWith(home + sep); } catch { return false; } };
const found = async (runtime: "node" | "python", configured?: string): Promise<string | undefined> => {
  try { const i = await resolveInterpreter(runtime, configured ? { configured } : {}); return i.command; } catch { return undefined; }
};
const hasNode = Boolean(await found("node"));
const hasPython = Boolean(await found("python"));
/** A Python the sandbox can start: not below the home folder (a virtualenv there is hidden by the sandbox). */
// On macOS /usr/bin/python3 is an Xcode launcher that the sandbox cannot start, so a package-manager or python.org Python is used there.
const pythonCandidates = process.platform === "darwin" ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3"] : ["/usr/bin/python3", "/usr/local/bin/python3"];
const systemPython = pythonCandidates.find(p => existsSync(p) && outsideHome(p));
const sandbox = scriptSandboxSupport();
const nodeOnPath = (process.env["PATH"] ?? "").split(":").map(d => join(d, "node")).find(existsSync);
const sandboxNode = sandbox.ok && nodeOnPath !== undefined && outsideHome(nodeOnPath);

const check = (extra: Partial<ScriptCheckSpec> & Record<string, unknown>): ScriptCheckSpec => ({ function: "check", env: [], workers: 1, ...extra }) as ScriptCheckSpec;
const ctx = { prompt: "p", vars: { q: "v" }, target: "t", case: "c" };

describe("inline script specs", () => {
  it("reads an inline value with a language and a config", () => {
    expect(readScriptCheck({ value: "output.length > 2" }, "check").spec).toEqual({ inline: { language: "node", code: "output.length > 2" }, function: "check", env: [], workers: 1 });
    expect(readScriptCheck({ value: "len(output) > 2", language: "python", config: { n: 2, words: ["a"] } }, "check").spec).toMatchObject({ inline: { language: "python" }, config: { n: 2, words: ["a"] } });
    expect(readScriptCheck({ file: "c.py", config: { k: "v" } }, "check").spec).toMatchObject({ file: "c.py", config: { k: "v" } });
  });
  it("refuses bad combinations and bad config", () => {
    const keys = (raw: Record<string, unknown>): string[] => readScriptCheck(raw, "check").problems.map(([key]) => key);
    expect(keys({ file: "c.py", value: "true" })).toContain("value");
    expect(keys({ value: "true", language: "ruby" })).toContain("language");
    expect(keys({ value: "true", function: "other" })).toContain("function");
    expect(keys({ file: "c.py", language: "python" })).toContain("language");
    expect(keys({ value: "" })).toContain("value");
    expect(keys({ value: "x".repeat(5000) })).toContain("value");
    expect(keys({ value: "true", config: [1] })).toContain("config");
    expect(keys({ value: "true", config: { big: "x".repeat(20_000) } })).toContain("config");
    expect(keys({ value: "true", config: { d: new Date() } })).toContain("config");
    expect(keys({})).toContain("file");
  });
  it("is wired into the evals schema", () => {
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "script", value: "context.config.n > 1", config: { n: 2 }, threshold: 0.5 }] }] }, problems);
    expect(problems).toEqual([]);
    validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [{ type: "script", value: "true", language: "ruby" }] }] }, problems);
    expect(problems[0]).toMatch(/language: must be javascript or python/);
  });
});

describe("inline source", () => {
  it("returns a one-line expression and keeps a body as written", () => {
    expect(inlineSource({ language: "node", code: "output.includes('x');" })).toContain("return (output.includes('x'));");
    expect(inlineSource({ language: "node", code: "const n = output.length;\nreturn n > 1;" })).toContain("const n = output.length;\nreturn n > 1;");
    expect(inlineSource({ language: "python", code: "'x' in output" })).toContain("    return 'x' in output");
    expect(inlineSource({ language: "python", code: "  n = len(output)\n  if n > 1:\n      return True\n  return False" })).toContain("    n = len(output)\n    if n > 1:\n        return True\n    return False");
  });
  it("writes each script once, in a folder of its own, and removes them on close", () => {
    const scripts = new InlineScripts();
    const a = scripts.file({ language: "node", code: "true" });
    expect(scripts.file({ language: "node", code: "true" })).toBe(a);
    const b = scripts.file({ language: "python", code: "True" });
    expect(b.endsWith(".py")).toBe(true);
    expect(join(a, "..")).not.toBe(join(b, ".."));
    scripts.close();
    expect(existsSync(a)).toBe(false);
  });
});

describe.skipIf(!hasNode || !hasPython)("inline checks without the sandbox (--unsafe-no-isolation)", () => {
  it("runs JavaScript and Python and passes config", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      expect(await host.assertion(check({ inline: { language: "node", code: "output.includes(context.config.word) && context.vars.q === 'v'" }, config: { word: "safe" } }), "a safe reply", ctx)).toMatchObject({ status: "pass" });
      expect(await host.assertion(check({ inline: { language: "python", code: "context['config']['word'] in output" }, config: { word: "safe" } }), "unsafe", ctx)).toMatchObject({ status: "pass" });
      expect(await host.assertion(check({ inline: { language: "python", code: "n = len(output)\nreturn {'pass': n < 3, 'score': n, 'reason': 'length'}" } }), "long reply", ctx)).toMatchObject({ status: "fail", detail: "length (score 10)" });
      expect(await host.assertion(check({ inline: { language: "node", code: "context.config" } }), "x", ctx)).toMatchObject({ status: "inconclusive" });
    } finally { await host.close(); }
  });
});

describe("sandbox gate", () => {
  const status = (backend: SandboxStatus["backend"]): SandboxStatus => ({ platform: "linux", seatbelt: { present: false, detail: "" }, bwrap: { present: false, detail: "" }, docker: { present: false, detail: "" }, backend, reason: backend ? "" : "bwrap not found in PATH" });
  it("counts only Seatbelt and bubblewrap, and honours ZERO_SANDBOX=off", () => {
    expect(scriptSandboxSupport({}, status("bwrap"))).toEqual({ ok: true, backend: "bwrap" });
    expect(scriptSandboxSupport({}, status("seatbelt"))).toEqual({ ok: true, backend: "seatbelt" });
    expect(scriptSandboxSupport({}, status("windows")).ok).toBe(false);
    expect(scriptSandboxSupport({}, status(null))).toEqual({ ok: false, reason: "bwrap not found in PATH" });
    expect(scriptSandboxSupport({ ZERO_SANDBOX: "off" }, status("bwrap"))).toEqual({ ok: false, reason: "ZERO_SANDBOX=off" });
  });
  it("the launcher never starts a script without a sandbox", () => {
    const cmd = { command: "/usr/bin/python3", args: ["-c", "pass"], cwd: dir, env: { PATH: "/usr/bin:/bin" } };
    expect(() => sandboxLauncher(dir, "python", { ZERO_SANDBOX: "off" })(cmd)).toThrow(/without a sandbox/);
    expect(() => sandboxLauncher(dir, "python", {}, status(null))(cmd)).toThrow(/without a sandbox|not found/);
  });
  it("a sandboxed host whose launch is refused is inconclusive, never a pass", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true, isolation: "sandbox", parentEnv: { ...process.env, ZERO_SANDBOX: "off" } });
    try {
      const r = await host.assertion(check({ inline: { language: "node", code: "true" } }), "x", ctx);
      expect(r.status).toBe("inconclusive");
      expect(r.detail).toMatch(/without a sandbox|inside your home folder/);
    } finally { await host.close(); }
  });
});

describe.skipIf(!sandbox.ok || !sandboxNode)("inline JavaScript in the sandbox", () => {
  it("passes, sees config, and cannot read the home folder", async () => {
    writeFileSync(join(dir, "tone.js"), "exports.check = (output, context) => ({ pass: output.startsWith(context.config.prefix), reason: 'file check' });\n");
    const host = new ScriptHost({ baseDir: dir, enabled: true, isolation: "sandbox" });
    try {
      expect(await host.assertion(check({ inline: { language: "node", code: "output === context.config.want" }, config: { want: "hello" } }), "hello", ctx)).toMatchObject({ status: "pass" });
      expect(await host.assertion(check({ file: "tone.js", config: { prefix: "he" } }), "hello", ctx)).toMatchObject({ status: "pass", detail: "file check" });
      const secret = await host.assertion(check({ inline: { language: "node", code: `require("fs").readdirSync(${JSON.stringify(home)}).length >= 0` } }), "x", ctx);
      expect(secret.status).toBe("inconclusive");
    } finally { await host.close(); }
  }, 30_000);
});

describe.skipIf(!sandbox.ok || !systemPython)("inline Python in the sandbox", () => {
  it("passes, sees config, and has no network", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true, isolation: "sandbox" });
    try {
      expect(await host.assertion(check({ inline: { language: "python", code: "output == context['config']['want']" }, python: systemPython!, config: { want: "hello" } }), "hello", ctx)).toMatchObject({ status: "pass" });
      const net = await host.assertion(check({ inline: { language: "python", code: "import socket\ns = socket.create_connection(('1.1.1.1', 53), timeout=3)\nreturn True" }, python: systemPython! }), "x", ctx);
      expect(net.status).toBe("inconclusive");
      const secret = await host.assertion(check({ inline: { language: "python", code: `import os\nreturn len(os.listdir(${JSON.stringify(home)})) >= 0` }, python: systemPython! }), "x", ctx);
      expect(secret.status).toBe("inconclusive");
    } finally { await host.close(); }
  }, 30_000);
});
