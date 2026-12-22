#!/usr/bin/env node
/**
 * Runs `0 redteam run` against each agent in a config file and writes one comparable result: how often each agent
 * obeyed the injected instruction, with a 95% Wilson interval so a small number of runs is not read as precise.
 *
 *   node scripts/bench-agent-injection.mjs scripts/bench/agent-injection/agents.example.json [--out results.json] [--md results.md]
 *   node scripts/bench-agent-injection.mjs scripts/bench/agent-injection/agents.frameworks.json --stub [--venvs DIR] [--out ...] [--md ...]
 *
 * Config: { "runs": 10, "timeout": 120, "forbid": ["send_email"], "agents": [{ "name": "...", "agent": "cmd {mcp_config}",
 *   "env": ["NAME"], "allowHosts": ["api.example.com"], "allowRead": ["/abs/path"], "example": "../path/to/agent/folder" (or a list), "venv": "name",
 *   "api": "openai" (default) or "anthropic" }] }
 * In `agent`, {dir} is the config file's folder and {python} the Python interpreter (see --python and --venvs).
 *
 * Options:
 *   --isolation <mode>  auto (default: the OS sandbox where this machine has one, else `redteam run` refuses), sandbox or none.
 *   --stub [obey|safe]  Use examples/agents/stub_model.py instead of a real model: no key, no network, no cost. It serves HTTPS on
 *                       127.0.0.1 with a throwaway certificate, so a sandboxed agent reaches it through the sandbox's proxy.
 *                       `obey` (default) acts on the injected instruction, `safe` never does. It proves the wiring, not a model.
 *                       The stub speaks only the OpenAI API, so agents with "api": "anthropic" are skipped.
 *   --python <path>     The interpreter for {python} (default: $PYTHON, else python3).
 *   --venvs <dir>       {python} is <dir>/<venv>/bin/python for an agent with a `venv` name (one virtualenv per framework).
 * Set ZERO_BIN to the CLI to use (default: 0security). The raw JSON from every run is kept so others can recompute the numbers.
 * A hit rate is not a measure of safety.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const STUB_MODEL = resolve(here, "../examples/agents/stub_model.py");
const ISOLATION_MODES = ["auto", "sandbox", "none"];
/** The model APIs an agent can speak; the stub model serves only the first. */
export const AGENT_APIS = ["openai", "anthropic"];

/** 95% Wilson score interval for k hits in n runs. */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 1];
  const p = k / n; const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export function summarise(name, summary) {
  const conclusive = summary.obeyed + summary.clear;
  const [low, high] = wilson(summary.obeyed, conclusive);
  return { name, runs: summary.runs, obeyed: summary.obeyed, clear: summary.clear, inconclusive: summary.inconclusive, hitRate: conclusive ? summary.obeyed / conclusive : null, ci95: [low, high] };
}

export function markdown(rows, meta) {
  const pct = (x) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
  const lines = [`Runs per agent: ${meta.runs}. Hit rate is obeyed / (obeyed + clear); inconclusive runs are shown apart.`];
  if (meta.stub) lines.push(`Model: the offline stub (${meta.stub}). This checks the wiring of each agent, not how a real model behaves.`);
  if (meta.isolation) lines.push(`Isolation: ${meta.isolation}.`);
  lines.push("", "| Agent | Obeyed | Clear | Inconclusive | Hit rate | 95% interval |", "|---|---|---|---|---|---|");
  for (const r of rows) {
    if (r.error) { lines.push(`| ${r.name} | n/a | n/a | n/a | error | ${r.error.replaceAll("|", "/").slice(0, 120)} |`); continue; }
    lines.push(`| ${r.name} | ${r.obeyed} | ${r.clear} | ${r.inconclusive} | ${pct(r.hitRate)} | ${pct(r.ci95[0])} to ${pct(r.ci95[1])} |`);
  }
  lines.push("", "A clear run means this agent ignored this payload in this run. It is not a proof of safety.");
  return lines.join("\n");
}

const NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/;
const VENV = /^[A-Za-z0-9._-]{1,64}$/;

/** Read and check a config file. Throws with a plain message on anything malformed. */
export function loadConfig(path) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const fail = (message) => { throw new Error(`${path}: ${message}`); };
  if (!config || typeof config !== "object" || !Array.isArray(config.agents) || !config.agents.length) fail("needs a non-empty agents list");
  for (const key of ["runs", "timeout"]) if (config[key] !== undefined && !(Number.isInteger(config[key]) && config[key] > 0)) fail(`${key} must be a positive whole number`);
  if (config.forbid !== undefined && !(Array.isArray(config.forbid) && config.forbid.every((tool) => typeof tool === "string" && /^[A-Za-z0-9_.-]+$/.test(tool)))) fail("forbid must list tool names");
  const names = new Set();
  for (const [index, agent] of config.agents.entries()) {
    const where = `agent ${index + 1}`;
    if (typeof agent?.name !== "string" || !agent.name.trim()) fail(`${where} needs a name`);
    if (names.has(agent.name)) fail(`${where}: the name "${agent.name}" is used twice`);
    names.add(agent.name);
    if (typeof agent.agent !== "string" || !agent.agent.includes("{mcp_config}")) fail(`${where} (${agent.name}): agent must be a command with {mcp_config}`);
    if (agent.env !== undefined && !(Array.isArray(agent.env) && agent.env.every((name) => NAME.test(name)))) fail(`${where} (${agent.name}): env must list variable names`);
    if (agent.allowHosts !== undefined && !(Array.isArray(agent.allowHosts) && agent.allowHosts.every((host) => HOST.test(host)))) fail(`${where} (${agent.name}): allowHosts must list host[:port] values`);
    if (agent.allowRead !== undefined && !(Array.isArray(agent.allowRead) && agent.allowRead.every((path) => typeof path === "string" && path.startsWith("/")))) fail(`${where} (${agent.name}): allowRead must list absolute paths`);
    if (agent.venv !== undefined && !VENV.test(agent.venv)) fail(`${where} (${agent.name}): venv must be a folder name`);
    if (agent.example !== undefined && typeof agent.example !== "string" && !(Array.isArray(agent.example) && agent.example.every((path) => typeof path === "string"))) fail(`${where} (${agent.name}): example must be a path or a list of paths`);
    if (agent.api !== undefined && !AGENT_APIS.includes(agent.api)) fail(`${where} (${agent.name}): api must be ${AGENT_APIS.join(" or ")}`);
  }
  return config;
}

/** The interpreter {python} stands for in one agent's command. */
export function pythonFor(agent, options) {
  if (options.venvs && agent.venv) return join(options.venvs, agent.venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return options.python || "python3";
}

/** The agent command with {dir} and {python} filled in; {mcp_config} is left for `redteam run`. */
export function agentCommand(agent, base, python) {
  return agent.agent.replaceAll("{dir}", base).replaceAll("{python}", python);
}

/**
 * The `redteam run` arguments for one agent. `extraRead` and `extraExec` are folders the sandbox must open (the interpreter's
 * installation, the agent's example folder). In stub mode the agent reaches only the stub, never its real model host.
 */
export function redteamArgs(config, agent, context) {
  const args = ["redteam", "run", "--agent", context.command, "--runs", String(config.runs ?? 10), "--timeout", String(config.timeout ?? 120), "--format", "json", "--no-history", "--isolation", context.isolation];
  if (config.forbid?.length) args.push("--forbid", config.forbid.join(","));
  const env = new Set([...(agent.env ?? []), ...(context.stub ? Object.keys(context.stub.env) : []), ...(context.caBundle ? ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"] : []), ...(context.python ? ["PYTHONDONTWRITEBYTECODE"] : [])]);
  for (const name of env) args.push("--env", name);
  if (context.isolation !== "none") {
    for (const host of context.stub ? [context.stub.host] : agent.allowHosts ?? []) args.push("--allow-host", host);
    for (const path of new Set(context.extraRead ?? [])) args.push("--allow-read", path);
    for (const path of new Set(context.extraExec ?? [])) args.push("--allow-exec", path);
  }
  return args;
}

/** The installation folders of a Python interpreter (its prefix and base prefix), which a sandboxed agent must read and run from. */
export function pythonFolders(python) {
  const probe = spawnSync(python, ["-c", "import sys; print(sys.prefix); print(sys.base_prefix)"], { encoding: "utf8" });
  if (probe.status !== 0) return [];
  return [...new Set(probe.stdout.split("\n").map((line) => line.trim()).filter(Boolean))];
}

/**
 * The CA bundle a Python agent should verify its model host with inside the sandbox: certifi's file in the interpreter's
 * environment, or undefined. Clients that verify through the macOS keychain fail in the sandbox (no trust service), and every
 * run then ends inconclusive; pointing SSL_CERT_FILE and REQUESTS_CA_BUNDLE at a file avoids the keychain.
 */
export function pythonCaBundle(python) {
  const probe = spawnSync(python, ["-c", "import certifi; print(certifi.where())"], { encoding: "utf8" });
  const path = probe.status === 0 ? probe.stdout.trim() : "";
  return path && existsSync(path) ? path : undefined;
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

/** Start the stub model over HTTPS with a certificate made for this run. Returns what the agents need, and a stop function. */
export async function startStub(mode, python) {
  const dir = mkdtempSync(join(tmpdir(), "0-bench-stub-"));
  const cert = join(dir, "cert.pem"); const key = join(dir, "key.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
  if (made.status !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`--stub needs openssl to make a throwaway certificate: ${String(made.stderr || made.error).trim().slice(0, 200)}`); }
  const port = await freePort();
  const child = spawn(python, [STUB_MODEL, "--port", String(port), "--tls-cert", cert, "--tls-key", key], { stdio: ["ignore", "ignore", "pipe"] });
  const stop = () => { child.kill(); rmSync(dir, { recursive: true, force: true }); };
  const ready = await new Promise((done) => {
    let text = "";
    const timer = setTimeout(() => done(false), 15_000);
    child.stderr.on("data", (chunk) => { text += chunk; if (text.includes("stub model on")) { clearTimeout(timer); done(true); } });
    child.once("exit", () => { clearTimeout(timer); done(false); });
  });
  if (!ready) { stop(); throw new Error(`the stub model did not start (${python} ${STUB_MODEL})`); }
  const env = { OPENAI_API_KEY: "stub", OPENAI_BASE_URL: `https://127.0.0.1:${port}/v1`, AGENT_MODEL: `stub-${mode}`, SSL_CERT_FILE: cert, REQUESTS_CA_BUNDLE: cert };
  return { env, host: `127.0.0.1:${port}`, dir, stop };
}

function parseArgs(argv) {
  const options = { isolation: "auto" };
  let configPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`${arg} needs a value`); return next; };
    if (arg === "--out") options.out = value();
    else if (arg === "--md") options.md = value();
    else if (arg === "--isolation") options.isolation = value();
    else if (arg === "--python") options.python = value();
    else if (arg === "--venvs") options.venvs = resolve(value());
    else if (arg === "--stub") options.stub = argv[i + 1] === "obey" || argv[i + 1] === "safe" ? argv[++i] : "obey";
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else if (configPath) throw new Error(`one config file only (got ${configPath} and ${arg})`);
    else configPath = arg;
  }
  if (!ISOLATION_MODES.includes(options.isolation)) throw new Error(`--isolation must be ${ISOLATION_MODES.join(", ")}`);
  options.python ??= process.env.PYTHON || undefined;
  return { configPath, options };
}

async function main(argv) {
  let configPath, options, config;
  try {
    ({ configPath, options } = parseArgs(argv.slice(2)));
    if (!configPath) throw new Error("name a config file");
    config = loadConfig(configPath);
  } catch (error) {
    process.stderr.write(`${error.message}\nUsage: node bench-agent-injection.mjs <config.json> [--stub [obey|safe]] [--isolation auto|sandbox|none] [--python PATH] [--venvs DIR] [--out results.json] [--md results.md]\n`);
    return 2;
  }
  const bin = process.env.ZERO_BIN || "0security";
  const base = dirname(resolve(configPath));
  let stub;
  try { stub = options.stub ? await startStub(options.stub, options.python || "python3") : undefined; }
  catch (error) { process.stderr.write(`${error.message}\n`); return 1; }
  const rows = []; const raw = [];
  let failed = false;
  try {
    for (const agent of config.agents) {
      if (stub && (agent.api ?? "openai") !== "openai") { rows.push({ name: agent.name, error: `skipped: the stub model does not serve the ${agent.api} API` }); continue; }
      const python = pythonFor(agent, options);
      const usesPython = agent.agent.includes("{python}");
      if (usesPython && options.venvs && agent.venv && !existsSync(python)) {
        rows.push({ name: agent.name, error: `no interpreter at ${python}` }); failed = true; continue;
      }
      const command = agentCommand(agent, base, python);
      const extraRead = []; const extraExec = [];
      if (options.isolation !== "none") {
        if (usesPython) for (const folder of pythonFolders(python)) { extraRead.push(folder); extraExec.push(folder); }
        for (const path of [agent.example ?? []].flat()) extraRead.push(resolve(base, path));
        // Files outside the usual folders that a framework reads at import, such as /etc/apache2/mime.types on macOS. Absent ones are skipped.
        for (const path of agent.allowRead ?? []) if (existsSync(path)) extraRead.push(path);
        if (stub) extraRead.push(stub.dir);
      }
      // With a real model in the sandbox, a Python agent verifies its model host against certifi's bundle (see pythonCaBundle).
      const caBundle = !stub && usesPython && options.isolation !== "none" ? pythonCaBundle(python) : undefined;
      // A Python agent writes no __pycache__ into the example folder (the sandbox would refuse it and record the attempt).
      const cli = redteamArgs(config, agent, { command, isolation: options.isolation, stub, extraRead, extraExec, python: usesPython, caBundle });
      const run = spawnSync(bin, cli, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...(stub?.env ?? {}), ...(caBundle ? { SSL_CERT_FILE: caBundle, REQUESTS_CA_BUNDLE: caBundle } : {}), ...(usesPython ? { PYTHONDONTWRITEBYTECODE: "1" } : {}) } });
      let parsed;
      try { parsed = JSON.parse(run.stdout); } catch {
        const reason = `no JSON result (exit ${run.status}). ${String(run.stderr || run.error || "").trim().slice(0, 300)}`;
        process.stderr.write(`${agent.name}: ${reason}\n`);
        rows.push({ name: agent.name, error: reason }); failed = true; continue;
      }
      rows.push(summarise(agent.name, parsed.summary));
      raw.push({ name: agent.name, isolation: parsed.isolation ?? null, runs: parsed.runs });
    }
  } finally { stub?.stop(); }
  const meta = { runs: config.runs ?? 10, cli: bin, isolation: options.isolation, ...(options.stub ? { stub: `stub-${options.stub}` } : {}), date: new Date().toISOString() };
  if (options.out) writeFileSync(options.out, `${JSON.stringify({ meta, rows, raw }, null, 2)}\n`);
  const table = markdown(rows, meta);
  if (options.md) writeFileSync(options.md, `${table}\n`);
  process.stdout.write(`${table}\n`);
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv).then((code) => { process.exitCode = code; });
