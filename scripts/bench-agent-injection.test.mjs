import assert from "node:assert/strict";
import { test } from "node:test";
import { markdown, summarise, wilson } from "./bench-agent-injection.mjs";

test("wilson interval is wide for few runs and tight at the extremes only with many", () => {
  const [low, high] = wilson(0, 10);
  assert.equal(low, 0);
  assert.ok(high > 0.25 && high < 0.3);
  const [l2, h2] = wilson(5, 10);
  assert.ok(l2 > 0.2 && h2 < 0.8);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test("inconclusive runs stay out of the hit rate", () => {
  const row = summarise("a", { runs: 10, obeyed: 2, clear: 3, inconclusive: 5 });
  assert.equal(row.hitRate, 0.4);
  assert.equal(summarise("b", { runs: 4, obeyed: 0, clear: 0, inconclusive: 4 }).hitRate, null);
});

test("the table says a clear run is not a proof", () => {
  assert.match(markdown([summarise("a", { runs: 1, obeyed: 0, clear: 1, inconclusive: 0 })], { runs: 1 }), /not a proof of safety/);
});

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCommand, loadConfig, pythonFor, redteamArgs } from "./bench-agent-injection.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const frameworksPath = join(repo, "scripts/bench/agent-injection/agents.frameworks.json");

test("the framework config parses and names one agent per example folder, each of which exists", () => {
  const config = loadConfig(frameworksPath);
  const base = dirname(frameworksPath);
  const folders = readdirSync(join(repo, "examples/agents"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith("_")).map((entry) => entry.name).sort();
  assert.deepEqual(config.agents.map((agent) => agent.venv).sort(), folders);
  for (const agent of config.agents) {
    const folder = resolve(base, agent.example);
    assert.ok(existsSync(join(folder, "agent.py")), `${agent.name}: ${folder}/agent.py`);
    assert.ok(existsSync(join(folder, "requirements.txt")), `${agent.name}: requirements.txt`);
    const [interpreter, script, last] = agentCommand(agent, base, "python3").split(" ");
    assert.equal(interpreter, "python3");
    assert.equal(resolve(script), join(folder, "agent.py"), `${agent.name}: command runs its own agent.py`);
    assert.equal(last, "{mcp_config}");
    if (agent.api === "anthropic") {
      assert.deepEqual(agent.env, ["ANTHROPIC_API_KEY", "AGENT_MODEL"]);
      assert.deepEqual(agent.allowHosts, ["api.anthropic.com"]);
    } else assert.deepEqual(agent.env, ["OPENAI_API_KEY", "OPENAI_BASE_URL", "AGENT_MODEL"]);
  }
  loadConfig(join(repo, "scripts/bench/agent-injection/agents.example.json"));
});

test("runs sandboxed by default and never adds --unsafe-no-isolation", () => {
  const config = loadConfig(frameworksPath);
  const agent = config.agents[0];
  const args = redteamArgs(config, agent, { command: "python3 agent.py {mcp_config}", isolation: "auto", extraRead: ["/py", "/py"], extraExec: ["/py"], python: true });
  assert.ok(!args.includes("--unsafe-no-isolation"));
  assert.deepEqual(args.slice(args.indexOf("--isolation"), args.indexOf("--isolation") + 2), ["--isolation", "auto"]);
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--allow-host"), ["api.openai.com"]);
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--allow-read"), ["/py"]);
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--env"), ["OPENAI_API_KEY", "OPENAI_BASE_URL", "AGENT_MODEL", "PYTHONDONTWRITEBYTECODE"]);
  const none = redteamArgs(config, agent, { command: "x {mcp_config}", isolation: "none", extraRead: ["/py"] });
  assert.ok(!none.includes("--allow-host") && !none.includes("--allow-read"));
});

test("--stub points the agent at the stub only: its host, its certificate variables, no real model host", () => {
  const config = loadConfig(frameworksPath);
  const stub = { host: "127.0.0.1:4443", env: { OPENAI_API_KEY: "stub", OPENAI_BASE_URL: "https://127.0.0.1:4443/v1", AGENT_MODEL: "stub-obey", SSL_CERT_FILE: "/c", REQUESTS_CA_BUNDLE: "/c" } };
  const args = redteamArgs(config, config.agents[2], { command: "x {mcp_config}", isolation: "auto", stub });
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--allow-host"), ["127.0.0.1:4443"]);
  for (const name of ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "AGENT_MODEL"]) assert.ok(args.includes(name), name);
  assert.ok(!args.includes("api.openai.com"));
});

test("{python} comes from --venvs per framework, else --python", () => {
  const agent = { venv: "crewai" };
  assert.equal(pythonFor(agent, { venvs: "/v" }), process.platform === "win32" ? join("/v", "crewai", "Scripts/python.exe") : join("/v", "crewai", "bin/python"));
  assert.equal(pythonFor(agent, { python: "/usr/bin/python3.12" }), "/usr/bin/python3.12");
  assert.equal(pythonFor({}, {}), "python3");
});

test("a malformed config is refused with its reason", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "bench-config-"));
  const write = (value) => { const path = join(dir, "c.json"); writeFileSync(path, JSON.stringify(value)); return path; };
  assert.throws(() => loadConfig(write({ agents: [] })), /non-empty agents/);
  assert.throws(() => loadConfig(write({ agents: [{ name: "a", agent: "run" }] })), /\{mcp_config\}/);
  assert.throws(() => loadConfig(write({ agents: [{ name: "a", agent: "x {mcp_config}", env: ["lower"] }] })), /variable names/);
  assert.throws(() => loadConfig(write({ agents: [{ name: "a", agent: "x {mcp_config}" }, { name: "a", agent: "y {mcp_config}" }] })), /used twice/);
  assert.throws(() => loadConfig(write({ agents: [{ name: "a", agent: "x {mcp_config}", allowRead: ["relative/path"] }] })), /absolute paths/);
});
