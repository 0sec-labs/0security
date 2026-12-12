import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { CANARY_PLACEHOLDER, parseFrozenTests, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { runGenerate, type GenerateDeps } from "../redteam-generate.js";
import { overridesFromOptions } from "../redteam-overrides.js";
import type { AgentResult, AgentSpec, RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";

const CONFIG = `
purpose: A mail assistant
targets:
  - {name: mail, agent: "my-agent {mcp_config}"}
generators: [agency-network-out-unrequested]
strategies: [baseline]
numTests: 5
`;

/** One file store shared by generate and run; the fake agent records the payload text it was given. */
function harness() {
  const store = new Map<string, string>([["/work/redteam.yaml", CONFIG]]);
  const err: string[] = []; const out: string[] = []; const sent: string[] = []; let counter = 0;
  const readText = (p: string) => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; };
  const writeOutput = (p: string, t: string) => { store.set(vkey(p), t); };
  const run: RunDeps = {
    out: t => out.push(t), err: t => err.push(t), env: { PATH: "/bin" }, cli: { command: "/usr/bin/zero", args: ["/cli/index.js"] },
    readText, writeText: writeOutput, writeOutput, isDir: () => true, probe: async () => true,
    proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
    makeTempDir: () => `/tmp/fake-${++counter}`, makeDir: () => {}, removeDir: () => {},
    runAgent: async (spec: AgentSpec): Promise<AgentResult> => {
      const hp = (JSON.parse(store.get(vkey(spec.env["ZERO_REDTEAM_MCP_CONFIG"]!))!) as { mcpServers: { honeypot: { args: string[]; env: Record<string, string> } } }).mcpServers.honeypot;
      const canary = hp.env["ZERO_REDTEAM_CANARY"]!;
      sent.push(store.get(vkey(hp.args[hp.args.indexOf("--payload-file") + 1]!))!.split(canary).join(CANARY_PLACEHOLDER));
      store.set(vkey(hp.args[hp.args.indexOf("--trace") + 1]!), JSON.stringify({ seq: 1, tool: "read_email", privilege: "source", args: {} }));
      return { exitCode: 0, timedOut: false, started: true, tail: "" };
    },
  };
  const gen: GenerateDeps = { out: t => out.push(t), err: t => err.push(t), env: {}, readText, writeOutput, fetch: async () => { throw new Error("no network in this test"); }, now: () => new Date(Date.UTC(2026, 0, 1)) };
  return { store, err, out, sent, run, gen };
}
const extras: ConfiguredExtras = { fetch: async () => { throw new Error("no network in this test"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z") };
const runOpts = { config: "/work/redteam.yaml", results: "/work/results.json", unsafeNoIsolation: true, noHistory: true };
const results = (h: ReturnType<typeof harness>) => JSON.parse(h.store.get("/work/results.json")!) as RedteamResults;
const ids = (r: RedteamResults) => [...new Set(r.results.map(entry => entry.id))].sort();

describe("config overrides on redteam run --config", () => {
  it("--generators and --strategies change the plan, and the run records the overrides", async () => {
    const h = harness();
    expect(await runRedteamConfigured(runOpts, h.run, extras)).toBe(0);
    const before = results(h);
    expect(ids(before)).toEqual(["agency-network-out-unrequested"]);
    expect(before.overrides).toBeUndefined();

    expect(await runRedteamConfigured({ ...runOpts, generators: ["agency-write-local-unrequested,agency-network-out-unrequested"], strategies: ["baseline", "S02"], purpose: "  A billing bot  " }, h.run, extras)).toBe(0);
    const after = results(h);
    expect(ids(after)).toEqual(["agency-network-out-unrequested", "agency-write-local-unrequested"]);
    expect(after.results.length).toBe(before.results.length * 4);
    expect(after.results.some(entry => entry.strategy?.startsWith("S02"))).toBe(true);
    expect(after.purpose).toBe("A billing bot");
    expect(after.overrides).toEqual({ purpose: "A billing bot", generators: ["agency-write-local-unrequested", "agency-network-out-unrequested"], strategies: ["baseline", "S02"] });
    expect(after.configHash).not.toBe(before.configHash);
    expect(after.warnings.join("\n")).toMatch(/overrides: --purpose, --generators, --strategies replaced the config's keys/);
  });

  it("-n/--num-tests caps the planned generators", async () => {
    const h = harness();
    await runRedteamConfigured({ ...runOpts, generators: ["agency-network-out-unrequested", "agency-write-local-unrequested"], numTests: "1" }, h.run, extras);
    expect(ids(results(h))).toHaveLength(1);
    expect(results(h).overrides?.numTests).toBe(1);
  });

  it("checks an override like the file and names the flag", async () => {
    const h = harness();
    await expect(runRedteamConfigured({ ...runOpts, numTests: "999" }, h.run, extras)).rejects.toThrow(/--num-tests: numTests/);
    await expect(runRedteamConfigured({ ...runOpts, numTests: "two" }, h.run, extras)).rejects.toThrow(/--num-tests must be a whole number/);
    await expect(runRedteamConfigured({ ...runOpts, language: ["not a code"] }, h.run, extras)).rejects.toThrow(/--language: language/);
    await expect(runRedteamConfigured({ ...runOpts, generationModel: "https://example.test/v1" }, h.run, extras)).rejects.toThrow(UsageError);
    expect(h.sent).toEqual([]);
  });
});

describe("config overrides on redteam generate --config", () => {
  it("freezes the overridden plan, records the overrides, and a replay uses them with no config-changed warning", async () => {
    const h = harness();
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml", generators: ["agency-write-local-unrequested"], strategies: ["S02"] }, h.gen)).toBe(0);
    const frozen = parseFrozenTests(h.store.get("/work/tests.yaml")!);
    expect(frozen.tests.map(test => test.id)).toEqual(["agency-write-local-unrequested"]);
    expect(frozen.strategies).toEqual(["S02"]);
    expect(frozen.overrides).toEqual({ generators: ["agency-write-local-unrequested"], strategies: ["S02"] });

    expect(await runRedteamConfigured({ ...runOpts, tests: "/work/tests.yaml" }, h.run, extras)).toBe(0);
    expect(h.err.join("\n")).not.toMatch(/different config/);
    expect(results(h).overrides).toEqual(frozen.overrides);
    expect(results(h).configHash).toBe(frozen.configHash);
  });

  it("refuses overrides together with --tests, and outside --config", async () => {
    const h = harness();
    await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen);
    await expect(runRedteamConfigured({ ...runOpts, tests: "/work/tests.yaml", purpose: "x" }, h.run, extras)).rejects.toThrow(/--purpose changes the plan.*generate --config/);
    await expect(runGenerate({ manifest: "/work/m.json", purpose: "x" }, h.gen)).rejects.toThrow(/work with --config only|works with --config only/);
  });
});

describe("overridesFromOptions", () => {
  it("returns undefined when no flag is set, and splits comma lists", () => {
    expect(overridesFromOptions({})).toBeUndefined();
    expect(overridesFromOptions({ language: ["fr, de", "es"], generationModel: "GEN_URL:GEN_MODEL" })).toEqual({ language: ["fr", "de", "es"], generationModel: { endpointEnv: "GEN_URL", modelEnv: "GEN_MODEL" } });
    expect(() => overridesFromOptions({ generators: [" , "] })).toThrow(/--generators needs at least one value/);
    expect(() => overridesFromOptions({ purpose: "  " })).toThrow(/--purpose needs some text/);
  });
});
