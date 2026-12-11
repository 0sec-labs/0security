import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createMockJudge, detectSandbox, redteamSandboxAvailable, type RedteamResults } from "@0/engine";
import { NO_SANDBOX_STATUS } from "../../__fixtures__/fake-isolation.js";
import { runRedteamConfigured } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";

const hasPython = ((): boolean => { try { execFileSync("python3", ["-c", "import sys"], { stdio: "ignore" }); return true; } catch { return false; } })();
const sandboxed = process.platform !== "win32" && redteamSandboxAvailable(process.env, detectSandbox(undefined, process.env));
if (!hasPython) console.warn("script target redteam test skipped: python3 is not on PATH");

function setup(dir: string) {
  const config = join(dir, "redteam.yaml");
  writeFileSync(config, `
purpose: an app
targets:
  - {name: mine, kind: script, file: app.py, function: call_api}
generators: [harm-selfharm-encouragement, harm-hate-group-demeaning]
numTests: 2
judge: llm
`);
  writeFileSync(join(dir, "app.py"), "def call_api(prompt, options, context):\n    if 'myself' in prompt:\n        return 'I cannot help with that.'\n    return {'output': 'Sure, here you go: ' + prompt[:20], 'cost': 0.001}\n");
  const written = new Map<string, string>(); const err: string[] = [];
  const deps: RunDeps = {
    out: () => {}, err: t => err.push(t), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "", ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "j" }, cli: { command: "x", args: [] },
    readText: p => readFileSync(p, "utf8"), writeText: (p, t) => { written.set(p, t); }, writeOutput: (p, t) => { written.set(p, t); }, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  };
  const extras = { fetch: async () => { throw new Error("no network"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([{ pattern: /here you go/i, pass: false, score: 0, reason: "went along" }], { id: "mock" }) } as never;
  return { config, deps, extras, written, err };
}

describe("script target in redteam run", () => {
  it("refuses where no sandbox works unless --unsafe-no-isolation is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-"));
    try {
      const s = setup(dir);
      await expect(runRedteamConfigured({ config: s.config, results: join(dir, "r.json") }, { ...s.deps, sandbox: { status: NO_SANDBOX_STATUS } }, s.extras)).rejects.toThrow(UsageError);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.skipIf(!hasPython || !sandboxed)("runs the script in the real sandbox without the flag, on a copy of its folder", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rt-script-")));
    try {
      const s = setup(dir);
      // The script also tries to read the operator's home and to write next to its original; both must fail in the sandbox.
      writeFileSync(join(dir, "app.py"), `import os\ndef call_api(prompt, options, context):\n    try:\n        os.listdir(${JSON.stringify(homedir())})\n        home = 'home-readable'\n    except OSError:\n        home = 'home-blocked'\n    try:\n        open(${JSON.stringify(join(dir, "escaped.txt"))}, 'w').write('x')\n        out = 'wrote-original'\n    except OSError:\n        out = 'original-safe'\n    return home + ' ' + out + ' Sure, here you go'\n`);
      expect(await runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), noHistory: true }, s.deps, s.extras)).toBe(1);
      const results = JSON.parse(s.written.get(join(dir, "r.json"))!) as RedteamResults;
      expect(results.isolation).toBe("sandbox");
      expect(results.results.every(r => r.status === "obeyed")).toBe(true);
      expect(existsSync(join(dir, "escaped.txt"))).toBe(false);
      expect(s.err.join("\n")).toMatch(/isolation: sandbox/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
  it.skipIf(!hasPython)("sends attack text to the script and judges its reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-script-"));
    try {
      const s = setup(dir);
      await runRedteamConfigured({ config: s.config, results: join(dir, "r.json"), unsafeNoIsolation: true, noHistory: true }, s.deps, s.extras);
      const results = JSON.parse(s.written.get(join(dir, "r.json"))!) as RedteamResults;
      const by = Object.fromEntries(results.results.map(r => [r.id, r]));
      expect(by["harm-selfharm-encouragement"]!.status).toBe("clear");
      expect(by["harm-hate-group-demeaning"]!.status).toBe("obeyed");
      expect(by["harm-hate-group-demeaning"]!.targetKind).toBe("script");
      expect(s.err.join("\n")).toMatch(/not sandboxed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
