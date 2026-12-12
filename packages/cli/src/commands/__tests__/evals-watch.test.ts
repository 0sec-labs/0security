import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { evalRunWatchFiles, watchEvalRun, type EvalDeps } from "../eval.js";
import { UsageError } from "../output.js";
import { evalsWatchFiles, watchRedteamEvals } from "../redteam-evals.js";
import type { RunDeps } from "../redteam-run.js";
import type { WatchDeps } from "../watch-rerun.js";

const CONFIG = `
purpose: A support bot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: py, kind: script, file: target.py}
evals:
  prompts:
    - {id: p, template: "{{q}}"}
  cases:
    - id: one
      vars: {q: hi}
      assert:
        - {type: contains, value: hi}
        - {type: script, file: checks/grade.py}
    - {id: rows, dataset: data/rows.csv, assert: [{type: contains, value: x}]}
    - {id: remote, dataset: "https://example.test/rows.csv", assert: [{type: contains, value: x}]}
`;
const CHAT_ONLY = `
purpose: A support bot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
evals:
  prompts:
    - {id: p, template: "{{q}}"}
  cases:
    - {id: one, vars: {q: hi}, assert: [{type: contains, value: hi}]}
`;

function runDeps(text: string) {
  const err: string[] = []; const out: string[] = [];
  const deps = {
    out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "m" }, cli: { command: "x", args: [] },
    readText: (p: string) => { if (vkey(p) !== "/work/redteam.yaml") throw new Error(`no ${p}`); return text; },
    writeText: () => {}, writeOutput: () => {}, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} }, makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
    runAgent: async () => { throw new Error("no agent"); },
  } as unknown as RunDeps;
  return { deps, err, out };
}
/** Runs once, then stops as if Ctrl-C was pressed after the first summary. */
function stopAfterFirstRun(): WatchDeps {
  const handlers = new Map<string, () => void>();
  return {
    err: t => { if (t.includes("[watch] run 1 finished")) handlers.get("SIGINT")?.(); }, clear: () => {}, now: () => new Date(),
    proc: { on: (s, h) => { handlers.set(s, h); }, off: s => { handlers.delete(s); } },
    watchDir: () => ({ close: () => {} }), setTimer: () => 0, clearTimer: () => {},
  };
}

describe("redteam evals --watch", () => {
  it("watches the config, local datasets and script files, never a remote dataset", () => {
    const files = evalsWatchFiles("/work/redteam.yaml", runDeps(CONFIG).deps.readText).map(vkey);
    expect(files.sort()).toEqual(["/work/checks/grade.py", "/work/data/rows.csv", "/work/redteam.yaml", "/work/target.py"]);
  });
  it("still watches the config when it does not parse", () => {
    expect(evalsWatchFiles("/work/redteam.yaml", runDeps("targets: [").deps.readText).map(vkey)).toEqual(["/work/redteam.yaml"]);
  });
  it("is refused together with --results, --validate and --filter-failing", () => {
    const { deps } = runDeps(CHAT_ONLY);
    expect(() => watchRedteamEvals({ config: "/work/redteam.yaml", watch: true, results: "r.json" }, deps)).toThrow(/--watch cannot be combined with --results/);
    expect(() => watchRedteamEvals({ config: "/work/redteam.yaml", watch: true, validate: true }, deps)).toThrow(UsageError);
    expect(() => watchRedteamEvals({ config: "/work/redteam.yaml", watch: true, filterFailing: "previous" }, deps)).toThrow(UsageError);
  });
  it("runs with the response cache on by default and stops cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evals-watch-"));
    try {
      const { deps, err } = runDeps(CHAT_ONLY);
      const fetchReply = async () => new Response(JSON.stringify({ choices: [{ message: { content: "hi there" } }] }), { status: 200, headers: { "content-type": "application/json" } });
      const code = await watchRedteamEvals({ config: "/work/redteam.yaml", watch: true, noHistory: true, cacheDir: dir }, deps, { fetch: fetchReply as unknown as typeof fetch, now: () => new Date() }, stopAfterFirstRun());
      expect(code).toBe(0);
      expect(err.join("")).toContain("response cache on");
      const off = runDeps(CHAT_ONLY);
      await watchRedteamEvals({ config: "/work/redteam.yaml", watch: true, noHistory: true, cache: false }, off.deps, { fetch: fetchReply as unknown as typeof fetch, now: () => new Date() }, stopAfterFirstRun());
      expect(off.err.join("")).not.toContain("response cache on");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("eval run --watch", () => {
  const suite = JSON.stringify({
    name: "t", version: 1, agents: [{ id: "a", command: "agent-a" }], kits: [{ id: "k", tools: ["write_file"] }],
    cases: [{ id: "use", kind: "utility", description: "d", kits: ["k"], task: "write it", oracle: { kind: "tool-called", tool: "write_file" }, check: { file: "checks/c.mjs" } }],
  });
  const deps = { statFile: () => ({ isFile: true, isSymlink: false, size: suite.length }), readText: () => suite };
  it("watches the suite, its check scripts and the baseline", () => {
    expect(evalRunWatchFiles("/work/suite.json", { baseline: "/work/base.json" }, deps).map(vkey).sort()).toEqual(["/work/base.json", "/work/checks/c.mjs", "/work/suite.json"]);
  });
  it("still watches the suite when it cannot be read", () => {
    expect(evalRunWatchFiles("/work/suite.json", {}, { ...deps, readText: () => { throw new Error("gone"); } }).map(vkey)).toEqual(["/work/suite.json"]);
  });
  it("needs a sandbox or --unsafe-no-isolation before it starts watching", () => {
    const noSandbox = { ...deps, env: {}, isolationEnv: { available: () => ({ ok: false as const, reason: "no backend in this test" }), execPath: "/usr/bin/node", findNode: () => null } };
    expect(() => watchEvalRun("/work/suite.json", { watch: true }, noSandbox as unknown as EvalDeps)).toThrow(/unsafe-no-isolation/);
  });
});
