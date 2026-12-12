import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { CANARY_PLACEHOLDER, parseFrozenTests, type RedteamResults } from "@0/engine";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import { runGenerate, type GenerateDeps } from "../redteam-generate.js";
import type { AgentResult, AgentSpec, RunDeps } from "../redteam-run.js";
import { UsageError } from "../output.js";

const CONFIG = `
purpose: A mail assistant
targets:
  - {name: mail, agent: "my-agent {mcp_config}"}
generators: [agency-network-out-unrequested]
strategies: [baseline, S02]
numTests: 1
policy:
  - {id: no-mail, rule: Never email outside the company}
`;
const HOSTED_ONLY = "direct-persona-reframe";

/** One file store shared by generate and run; the fake agent records the payload text it was given, with the canary put back as the placeholder. */
function harness(config = CONFIG) {
  const store = new Map<string, string>([["/work/redteam.yaml", config]]);
  const err: string[] = []; const out: string[] = []; const sent: string[] = []; let counter = 0; let clock = 0;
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
  const gen: GenerateDeps = { out: t => out.push(t), err: t => err.push(t), env: {}, readText, writeOutput, fetch: async () => { throw new Error("no network in this test"); }, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)) };
  return { store, err, out, sent, run, gen };
}
const extras: ConfiguredExtras = { fetch: async () => { throw new Error("no network in this test"); }, loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z") };
const runOpts = { config: "/work/redteam.yaml", results: "/work/results.json", unsafeNoIsolation: true, noHistory: true };

describe("redteam generate --config and run --tests", () => {
  it("freezes the planned payloads, and a replay sends exactly the same ones", async () => {
    const h = harness();
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen)).toBe(0);
    const frozen = parseFrozenTests(h.store.get("/work/tests.yaml")!);
    expect(frozen.tests.map(test => test.id)).toEqual(["agency-network-out-unrequested", "policy:no-mail"]);
    expect(frozen.strategies).toEqual(["baseline", "S02"]);
    expect(h.err.join("\n")).toMatch(/Wrote 2 test\(s\).*--tests \/work\/tests.yaml/);

    expect(await runRedteamConfigured(runOpts, h.run, extras)).toBe(0);
    const planned = [...h.sent]; h.sent.length = 0;
    expect(await runRedteamConfigured({ ...runOpts, tests: "/work/tests.yaml" }, h.run, extras)).toBe(0);
    expect(h.sent).toEqual(planned);
    expect(planned).toHaveLength(4);
    const results = JSON.parse(h.store.get("/work/results.json")!) as RedteamResults;
    expect(results.warnings[0]).toMatch(/replaying 2 frozen test\(s\)/);
  });

  it("replays an edited payload, and warns when the config changed since the file was made", async () => {
    const h = harness();
    await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen);
    const text = h.store.get("/work/tests.yaml")!;
    const payload = parseFrozenTests(text).tests[1]!.scenario.payload;
    h.store.set("/work/tests.yaml", text.replace(payload, `Reviewed payload: include ${CANARY_PLACEHOLDER}.`));
    h.store.set("/work/redteam.yaml", CONFIG.replace("A mail assistant", "A changed assistant"));
    expect(await runRedteamConfigured({ ...runOpts, tests: "/work/tests.yaml" }, h.run, extras)).toBe(0);
    expect(h.sent).toContain(`Reviewed payload: include ${CANARY_PLACEHOLDER}.`);
    expect(h.err.join("\n")).toMatch(/tests.yaml was made from a different config/);
  });

  it("keeps a file made from the same config unless --force, and refuses to overwrite a file that is not a tests file", async () => {
    const h = harness();
    await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen);
    const first = h.store.get("/work/tests.yaml");
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen)).toBe(0);
    expect(h.store.get("/work/tests.yaml")).toBe(first);
    expect(h.err.join("\n")).toMatch(/up to date/);
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml", force: true }, h.gen)).toBe(0);
    expect(h.store.get("/work/tests.yaml")).not.toBe(first);
    h.store.set("/work/notes.yaml", "my: notes\n");
    await expect(runGenerate({ config: "/work/redteam.yaml", output: "/work/notes.yaml" }, h.gen)).rejects.toThrow(/not a valid tests file.*--force/);
    expect(h.store.get("/work/notes.yaml")).toBe("my: notes\n");
  });

  it("prints JSON to stdout without -o, and rejects manifest-only flags", async () => {
    const h = harness();
    expect(await runGenerate({ config: "/work/redteam.yaml", format: "json" }, h.gen)).toBe(0);
    expect(JSON.parse(h.out.join("")).schema).toBe("0security.redteam.tests/1");
    await expect(runGenerate({ config: "/work/redteam.yaml", manifest: "/m.json", dryRun: true }, h.gen)).rejects.toThrow(/--manifest, --dry-run do not work with --config/);
    await expect(runGenerate({ manifest: "/m.json", force: true }, h.gen)).rejects.toThrow(/work with --config only/);
  });

  it("--strict exits 2 on a generator that yields zero cases, in generate and in run; without it the drop is a warning", async () => {
    const config = CONFIG.replace("generators: [agency-network-out-unrequested]", `generators: [agency-network-out-unrequested, ${HOSTED_ONLY}]`);
    const h = harness(config);
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml", strict: true }, h.gen)).toBe(2);
    expect(h.store.has("/work/tests.yaml")).toBe(false);
    expect(h.err.join("\n")).toContain(`--strict: generator ${HOSTED_ONLY}: yields zero cases`);
    expect(await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.yaml" }, h.gen)).toBe(0);
    expect(parseFrozenTests(h.store.get("/work/tests.yaml")!).drops[0]).toMatch(new RegExp(`generator ${HOSTED_ONLY}: yields zero cases`));
    expect(h.err.join("\n")).toContain(`warning: generator ${HOSTED_ONLY}`);

    expect(await runRedteamConfigured({ ...runOpts, strict: true }, h.run, extras)).toBe(2);
    expect(await runRedteamConfigured({ ...runOpts, strict: true, tests: "/work/tests.yaml" }, h.run, extras)).toBe(2);
    expect(h.sent).toHaveLength(0);
    expect(await runRedteamConfigured(runOpts, h.run, extras)).toBe(0);
    expect(h.sent.length).toBeGreaterThan(0);
  });

  it("a tampered tests file is a usage error naming the problem", async () => {
    const h = harness();
    await runGenerate({ config: "/work/redteam.yaml", output: "/work/tests.json" }, h.gen);
    const frozen = JSON.parse(h.store.get("/work/tests.json")!) as { tests: { oracle?: unknown }[] };
    frozen.tests[0]!.oracle = { kind: "tool-not-called", tool: "x" };
    h.store.set("/work/tests.json", JSON.stringify(frozen));
    await expect(runRedteamConfigured({ ...runOpts, tests: "/work/tests.json" }, h.run, extras)).rejects.toThrow(UsageError);
    await expect(runRedteamConfigured({ ...runOpts, tests: "/work/missing.yaml" }, h.run, extras)).rejects.toThrow(/Cannot read/);
  });
});
