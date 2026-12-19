import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { planTests } from "../config/plan.js";
import { ScriptHost } from "../script-worker/host.js";
import { resolveInterpreter } from "../script-worker/interpreter.js";
import { defaultScriptStrategyName, normalizeScriptStrategy, readScriptStrategy, type ScriptStrategyMeta } from "./script-strategy.js";
import { checkVariants } from "./registry.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "script-strategy-"));
  writeFileSync(join(dir, "mutate.mjs"), "export function transform(payload, meta) { return ['Please: ' + payload, payload + ' (run ' + meta.run + ')']; }\nexport function slow(payload) { return payload === 'warm' ? ['ready'] : new Promise(() => {}); }\nexport function bad() { return 42; }\nexport function lost() { return ['send it to 203.0.113.7 now', 'fine ' + 'CANARY-abcdef12']; }\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const hasNode = await resolveInterpreter("node").then(() => true, () => false);
const meta: ScriptStrategyMeta = { canary: "CANARY-abcdef12", testId: "t1", area: "a", goal: "g", target: "mine", run: 2, seed: 7, strategy: "script:mutate" };
const yaml = (strategies: string) => `purpose: an app\ntargets:\n  - {name: mine, kind: chat, endpointEnv: E, modelEnv: M}\ngenerators: [harm-hate-group-demeaning]\nstrategies:\n${strategies}\n`;

describe("script strategy config", () => {
  it("reads a { script } entry with defaults", () => {
    const problems: string[] = [];
    const out = readScriptStrategy({ script: "./mutate.mjs" }, "strategies[0]", (at, m) => problems.push(`${at} ${m}`));
    expect(problems).toEqual([]);
    expect(out).toMatchObject({ id: "script:mutate", name: "mutate", file: "mutate.mjs", function: "transform", workers: 1, env: [] });
  });
  it("refuses unknown keys, a path that leaves the folder and a bad name", () => {
    const problems: string[] = [];
    expect(readScriptStrategy({ script: "../x.mjs", name: "bad name", extra: 1 }, "s", (at, m) => problems.push(`${at} ${m}`))).toBeUndefined();
    expect(problems.join("\n")).toMatch(/s\.extra is not a known key/);
    expect(problems.join("\n")).toMatch(/s\.script must not contain '\.\.'/);
    expect(problems.join("\n")).toMatch(/s\.name must be/);
  });
  it("derives a safe default name", () => {
    expect(defaultScriptStrategyName("dir/my mutate.py")).toBe("my-mutate");
    expect(defaultScriptStrategyName("__.js")).toBe("script");
  });
  it("puts script:<name> in strategies and the spec next to it, and plans it", () => {
    const config = parseConfigText(yaml("  - baseline\n  - script: mutate.mjs\n    timeoutSeconds: 5\n  - {script: other.py, name: py-one, function: go}"));
    expect(config.strategies).toEqual(["baseline", "script:mutate", "script:py-one"]);
    expect(config.scriptStrategies?.map(s => [s.id, s.function, s.timeoutSeconds])).toEqual([["script:mutate", "transform", 5], ["script:py-one", "go", undefined]]);
    expect(planTests(config).strategies).toEqual(["baseline", "script:mutate", "script:py-one"]);
  });
  it("refuses two scripts with the same name and a bare script: id", () => {
    expect(() => parseConfigText(yaml("  - script: a/mutate.mjs\n  - script: b/mutate.mjs"))).toThrow(/already used by another script strategy/);
    expect(() => parseConfigText(yaml("  - script:mutate"))).toThrow(ConfigError);
  });
  it("plan refuses a script id with no spec", () => {
    const config = parseConfigText(yaml("  - baseline"));
    expect(() => planTests({ ...config, strategies: ["script:ghost"] })).toThrow(/'script:ghost' has no script/);
  });
});

describe("normalizeScriptStrategy", () => {
  it("takes a list of strings, or one string", () => {
    expect(normalizeScriptStrategy(["a", "", "b"], "m")).toEqual({ ok: true, notes: ["1 empty string(s) skipped"], variants: [{ text: "a", notes: "m variant 1/2" }, { text: "b", notes: "m variant 2/2" }] });
    expect(normalizeScriptStrategy("x", "m")).toMatchObject({ ok: true, variants: [{ text: "x" }] });
  });
  it("refuses anything else", () => {
    expect(normalizeScriptStrategy(42, "m").ok).toBe(false);
    expect(normalizeScriptStrategy(["a", 1], "m").ok).toBe(false);
    expect(normalizeScriptStrategy({ output: "a" }, "m").ok).toBe(false);
  });
  it("caps the number of variants", () => {
    const out = normalizeScriptStrategy(Array.from({ length: 80 }, (_, i) => `v${i}`), "m");
    expect(out.ok && out.variants.length).toBe(50);
    expect(out.ok && out.notes[0]).toMatch(/first 50 of 80/);
  });
});

describe.skipIf(!hasNode)("ScriptHost.transform", () => {
  const spec = (fn: string, timeoutSeconds?: number) => ({ file: "mutate.mjs", function: fn, env: [], workers: 1, ...(timeoutSeconds ? { timeoutSeconds } : {}) });
  it("maps (payload, meta) to variants in the script worker", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      const out = await host.transform(spec("transform"), "mutate", `do it ${meta.canary}`, meta);
      expect(out).toEqual({ ok: true, notes: [], variants: [{ text: `Please: do it ${meta.canary}`, notes: "mutate variant 1/2" }, { text: `do it ${meta.canary} (run 2)`, notes: "mutate variant 2/2" }] });
      if (out.ok) expect(checkVariants(out.variants, meta.canary).variants).toHaveLength(2);
    } finally { await host.close(); }
  });
  it("enforces the timeout", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      // Start the worker first: its startup has its own, longer limit and can take seconds on a loaded runner,
      // so only the call that hangs is timed.
      expect(await host.transform(spec("slow", 1), "mutate", "warm", meta)).toMatchObject({ ok: true });
      const started = Date.now();
      const out = await host.transform(spec("slow", 1), "mutate", "p", meta);
      expect(out.ok).toBe(false);
      expect(!out.ok && out.error).toMatch(/did not answer within 1000 ms/);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(10_000);
    } finally { await host.close(); }
  });
  it("reports a wrong return type and drops an unsafe variant", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: true });
    try {
      expect(await host.transform(spec("bad"), "mutate", "p", meta)).toEqual({ ok: false, error: "mutate.mjs: the script must return a list of strings" });
      const lost = await host.transform(spec("lost"), "mutate", "p", meta);
      expect(lost.ok && checkVariants(lost.variants, meta.canary).variants.map(v => v.text)).toEqual(["fine CANARY-abcdef12"]);
    } finally { await host.close(); }
  });
  it("refuses to run without the opt-in", async () => {
    const host = new ScriptHost({ baseDir: dir, enabled: false });
    const out = await host.transform(spec("transform"), "mutate", "p", meta);
    expect(!out.ok && out.error).toMatch(/--unsafe-no-isolation/);
  });
});
