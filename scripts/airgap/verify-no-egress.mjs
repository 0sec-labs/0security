#!/usr/bin/env node
/**
 * Checks offline inventory and automatic outbound connections with DO_NOT_TRACK=1 or ZERO_OFFLINE=1.
 *
 *   node scripts/airgap/verify-no-egress.mjs [--cli dist/0.js] [--json]
 *
 * A recorder is preloaded into every run (scripts/airgap/egress-recorder.cjs). It records and
 * refuses any socket, name lookup, fetch or network launcher that is not loopback. The model
 * endpoint is a stub server on 127.0.0.1, so a one-shot prompt completes without leaving the host.
 *
 * DO_NOT_TRACK=1 turns off every automatic background call: telemetry, crash reports, the update
 * check, the model catalog and price lookups. Calls you start yourself (a scan target, an SBOM
 * advisory lookup, web search) are not covered; for a true air gap, firewall the network.
 * Each run also points telemetry at a non-loopback host, so a leak would be recorded and refused.
 *
 * The run fails when
 *  - an offline scenario attempts any non-loopback connection;
 *  - a command does not complete as expected;
 *  - the control run (DO_NOT_TRACK unset) records no attempt, which would mean the recorder sees nothing.
 *
 * --cli is a JavaScript entry point that Node.js runs, because the recorder rides on NODE_OPTIONS. The default is the
 * bundle `pnpm build` writes to dist/0.js (the program the npm package ships), else packages/cli/dist/index.js. For an
 * installed copy, pass the package's launcher: <install dir>/.0security/lib/node_modules/0security/bin/0.js for the
 * install script and the offline bundle, /app/dist/0.js in the container image.
 * For the strongest check, also run it in a container with no network: see docs, "Air-gapped".
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const defaultCli = [join(here, "..", "..", "dist", "0.js"), join(here, "..", "..", "packages", "cli", "dist", "index.js")].find((path) => existsSync(path))
  ?? join(here, "..", "..", "dist", "0.js");
const cli = resolve(option("--cli", defaultCli));
const recorder = join(here, "egress-recorder.cjs");
const TIMEOUT_MS = Number(option("--timeout", "90000"));

if (!existsSync(cli)) {
  console.error(`CLI not found at ${cli}. Build it first with pnpm build, or pass --cli <entry point>.`);
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "0-airgap-"));
const fixture = join(work, "project");
mkdirSync(fixture);
writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "airgap-fixture", version: "1.0.0", dependencies: { left: "1.0.0" } }));
writeFileSync(join(fixture, "package-lock.json"), JSON.stringify({
  name: "airgap-fixture", version: "1.0.0", lockfileVersion: 3, requires: true,
  packages: { "": { name: "airgap-fixture", version: "1.0.0", dependencies: { left: "1.0.0" } }, "node_modules/left": { version: "1.0.0" } },
}));

// Stub model endpoint on loopback. Answers chat completions and responses with a fixed reply.
let modelRequests = 0;
const stub = createServer((req, res) => {
  modelRequests += 1;
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let wantsStream = false;
    try { wantsStream = JSON.parse(body).stream === true; } catch {}
    const responses = req.url?.endsWith("/responses");
    const usage = responses ? { input_tokens: 5, output_tokens: 1, total_tokens: 6 } : { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
    if (wantsStream) {
      res.setHeader("Content-Type", "text/event-stream");
      const send = (event, data) => res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
      if (responses) {
        const message = { id: "m1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ready" }] };
        send("response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "ready" });
        send("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: message });
        send("response.completed", { type: "response.completed", response: { id: "r1", object: "response", status: "completed", model: "stub", output: [message], usage } });
      } else {
        send("", { id: "c1", object: "chat.completion.chunk", model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: null }] });
        send("", { id: "c1", object: "chat.completion.chunk", model: "stub", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
        res.write("data: [DONE]\n\n");
      }
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (responses) {
      res.end(JSON.stringify({ id: "r1", object: "response", status: "completed", model: "stub",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ready" }] }], usage }));
    } else {
      res.end(JSON.stringify({ id: "c1", object: "chat.completion", model: "stub",
        choices: [{ index: 0, message: { role: "assistant", content: "ready" }, finish_reason: "stop" }], usage }));
    }
  });
});
await new Promise((ready) => stub.listen(0, "127.0.0.1", ready));
const port = stub.address().port;

function baseEnv(label, silent) {
  const home = join(work, `home-${label}`);
  mkdirSync(home, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    NODE_OPTIONS: `--require ${recorder}`,
    AIRGAP_LOG: join(work, `${label}.jsonl`),
    OPENAI_API_KEY: "synthetic-airgap-key",
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    ZERO_SELECTED_PROVIDER: "openai",
    ZERO_MODEL: "stub",
    CI: "1",
    // A telemetry destination that is not loopback: with DO_NOT_TRACK unset the CLI tries it,
    // and the recorder refuses and logs the attempt.
    ZERO_ANALYTICS_POSTHOG_KEY: "phc_airgapverifier000000000000",
    ZERO_ANALYTICS_POSTHOG_HOST: "https://posthog.invalid",
  };
  if (silent) env.DO_NOT_TRACK = "1";
  // Telemetry lifecycle events are skipped under CI, so the control runs without it.
  else delete env.CI;
  return env;
}

function run(label, argv, { silent = true, offline = false } = {}) {
  const env = baseEnv(label, silent);
  if (offline) env.ZERO_OFFLINE = "1";
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...argv], { env, cwd: fixture, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      const log = existsSync(env.AIRGAP_LOG) ? readFileSync(env.AIRGAP_LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      done({ label, status, signal, output, attempts: log });
    });
  });
}

const scenarios = [
  { label: "offline-inventory", argv: ["config", "doctor", "--offline", "--json"], silent: false, expect: r => r.status === 0 && /"mode": "inventory"/.test(r.output) && modelRequests === 0 },
  { label: "version", argv: ["--version"], expect: (r) => r.status === 0 },
  { label: "sbom-generate", argv: ["sbom", "generate", ".", "--format", "cyclonedx", "--output", join(work, "sbom.json")], expect: (r) => r.status === 0 && existsSync(join(work, "sbom.json")) },
  { label: "one-shot-prompt", argv: ["-p", "Reply with the word ready"], expect: (r, requests) => r.status === 0 && requests > 0 },
  { label: "offline-env", argv: ["-p", "Reply with the word ready"], silent: false, offline: true, expect: (r, requests) => r.status === 0 && requests > 0 },
];

const rows = [];
let failed = false;
for (const scenario of scenarios) {
  const before = modelRequests;
  const result = await run(scenario.label, scenario.argv, scenario);
  const leaked = result.attempts.filter((attempt) => attempt.blocked);
  const behaved = scenario.expect(result, modelRequests - before);
  if (leaked.length > 0 || !behaved) failed = true;
  rows.push({ scenario: scenario.label, exit: result.status, behaved, attempts: leaked.map((a) => `${a.kind} ${a.target}`), tail: behaved ? "" : result.output.split("\n").slice(-6).join("\n") });
}

// Control: the same one-shot prompt without DO_NOT_TRACK must be seen trying to send telemetry.
const control = await run("control", ["-p", "Reply with the word ready"], { silent: false });
const controlSeen = control.attempts.some((attempt) => attempt.blocked);
if (!controlSeen) failed = true;
stub.close();

if (flag("--json")) {
  console.log(JSON.stringify({ ok: !failed, rows, control: { seen: controlSeen, attempts: control.attempts } }, null, 2));
} else {
  console.log("Air-gap check for offline inventory, DO_NOT_TRACK and ZERO_OFFLINE (non-loopback attempts are recorded and refused)\n");
  for (const row of rows) {
    const verdict = row.attempts.length === 0 && row.behaved ? "ok  " : "FAIL";
    console.log(`${verdict} ${row.scenario.padEnd(20)} exit ${String(row.exit).padEnd(4)} attempts: ${row.attempts.length === 0 ? "none" : row.attempts.join(", ")}`);
    if (row.tail) console.log(row.tail.replace(/^/gm, "     "));
  }
  console.log(`${controlSeen ? "ok  " : "FAIL"} control (DO_NOT_TRACK unset) recorder saw ${control.attempts.length} attempt(s): ${control.attempts.map((a) => `${a.kind} ${a.target}`).join(", ") || "none"}`);
  console.log(failed ? "\nFAILED: 0 attempted an automatic connection that DO_NOT_TRACK should have prevented, or a check did not run as expected." : "\nPASSED: no non-loopback connection was attempted in the offline checks.");
}
process.exit(failed ? 1 : 0);
