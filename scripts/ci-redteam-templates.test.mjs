// Contract tests for the red-team CI gate templates in deploy/ci/redteam/ (GitHub Actions, GitLab CI, Bitbucket Pipelines).
// The gate commands of each template run for real in a shell with a stand-in `0security` that records its arguments and
// exits as told, so the exit-code contract (0 clear, 1 failed threshold or new failure, 2 inconclusive) is tested, not assumed.
// One more test drives the built CLI against a local chat endpoint when packages/cli/dist exists. No external network, no model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digestPins, findStaleDigests } from "./bump-docs-pins.mjs";

const repo = new URL("..", import.meta.url).pathname;
const { parse } = createRequire(join(repo, "packages/cli/package.json"))("yaml");
const cliVersion = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
const read = (path) => readFileSync(join(repo, path), "utf8");
const FILES = ["deploy/ci/redteam/github-actions.yml", "deploy/ci/redteam/gitlab-ci.yml", "deploy/ci/redteam/bitbucket-pipelines.yml"];

/** The gate step of each template as a shell script: everything after the install, for the evals job and the agent job. */
function gateScripts() {
  const github = parse(read(FILES[0])).jobs;
  const gitlab = parse(read(FILES[1]));
  const bitbucket = parse(read(FILES[2])).pipelines["pull-requests"]["**"].map((entry) => entry.step.script.slice(1).join("\n"));
  return {
    "github evals": github.evals.steps.find((s) => s.name?.startsWith("Run the evals")).run,
    "github agent": github.agent.steps.find((s) => s.name?.startsWith("Run the agent")).run,
    "gitlab evals": gitlab["redteam-evals"].script.slice(1).join("\n"),
    "gitlab agent": gitlab["redteam-agent"].script.slice(1).join("\n"),
    "bitbucket evals": bitbucket[0],
    "bitbucket agent": bitbucket[1],
  };
}

function fakeBin(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "0security"), [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$FAKE_LOG"',
    'if [ "$2" = history ] || [ "$1 $2" = "redteam history" ]; then exit "${FAKE_COMPARE_EXIT:-0}"; fi',
    'exit "${FAKE_RUN_EXIT:-0}"',
  ].join("\n"));
  chmodSync(join(bin, "0security"), 0o755);
  return bin;
}

function runGate(script, { run = 0, compare = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "0-redteam-gate-"));
  const log = join(dir, "log");
  writeFileSync(log, "");
  const result = spawnSync("bash", ["-e", "-c", script], { cwd: dir, encoding: "utf8", env: { PATH: `${fakeBin(dir)}:/usr/bin:/bin`, FAKE_LOG: log, FAKE_RUN_EXIT: String(run), FAKE_COMPARE_EXIT: String(compare) } });
  return { status: result.status, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

test("every template is valid YAML and pins the CLI to this release, fetching only that tag", () => {
  for (const file of FILES) {
    const text = read(file);
    parse(text);
    assert.ok(new RegExp(`${cliVersion.replaceAll(".", "\\.")}['"]?\\s*(?:#|//) Pin the CLI`).test(text), `${file} pins ${cliVersion}`);
    for (const url of text.match(/https:\/\/[^\s"']+/g) ?? []) assert.ok(/^https:\/\/(raw\.githubusercontent\.com\/0sec-labs\/0security\/v\$\{VERSION\}|github\.com\/0sec-labs\/0security\/releases\/download\/v\$\{VERSION\})/.test(url), `${file}: ${url}`);
    assert.ok(!/releases\/latest|\/main\//.test(text.replace(/branches: \[main\]/, "")), `${file} does not follow latest or main`);
    const curls = text.split("\n").filter((l) => /\bcurl\b/.test(l) && !l.includes("fetch() {"));
    assert.deepEqual(curls, [], `${file}: every download goes through the checksummed fetch`);
    for (const pin of digestPins(text)) assert.equal(pin.version, cliVersion, `${file}: ${pin.path} is pinned for the tag the template fetches`);
    assert.ok(digestPins(text).length >= 1, `${file} pins install.sh`);
  }
  assert.deepEqual(findStaleDigests(repo), []);
});

test("no run block interpolates an expression, and secrets reach only the gate step", () => {
  const github = parse(read(FILES[0]));
  for (const job of Object.values(github.jobs)) for (const step of job.steps) {
    if (step.run !== undefined) assert.ok(!step.run.includes("${{"), `step "${step.name}" interpolates an expression into its script`);
    if (step.name?.startsWith("Install")) assert.equal(step.env, undefined, "the install step sees no secret");
  }
  assert.equal(github.permissions.contents, "read");
  assert.equal(github.permissions["security-events"], undefined, "the gate needs no code-scanning permission");
  // Fork pull requests get no secrets and would run the fork's agent: both jobs skip them.
  for (const job of Object.values(github.jobs)) assert.match(job.if, /head\.repo\.full_name == github\.repository/);
  for (const step of Object.values(github.jobs).flatMap((j) => j.steps)) if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned by commit`);
});

test("the gate asks for JUnit and the right saved-run kind, and keeps the report even when it fails", () => {
  const scripts = gateScripts();
  for (const [name, script] of Object.entries(scripts)) {
    assert.match(script, /--format junit -o redteam-(evals|run)\.xml/, name);
    assert.ok(name.endsWith("evals") ? script.includes("redteam evals --config redteam.yaml --min-pass") : script.includes("redteam run --config redteam.yaml --unsafe-no-isolation"), name);
    if (!name.startsWith("bitbucket")) assert.ok(script.includes(`history compare previous latest --kind ${name.endsWith("evals") ? "eval" : "attack"} --config redteam.yaml --fail-on-new`), name);
  }
  const github = parse(read(FILES[0])).jobs;
  for (const job of [github.evals, github.agent]) assert.equal(job.steps.find((s) => s.uses?.startsWith("actions/upload-artifact")).if, "always()");
  for (const key of ["redteam-evals", "redteam-agent"]) assert.equal(parse(read(FILES[1]))[key].artifacts.when, "always");
  assert.equal(parse(read(FILES[1]))["redteam-evals"].artifacts.reports.junit, "redteam-evals.xml");
});

test("the gate exits with the run's code first, then the history comparison's", () => {
  for (const [name, script] of Object.entries(gateScripts())) {
    const history = !name.startsWith("bitbucket");
    assert.equal(runGate(script).status, 0, `${name}: clear`);
    assert.equal(runGate(script, { run: 1 }).status, 1, `${name}: below the threshold or obeyed`);
    assert.equal(runGate(script, { run: 2 }).status, 2, `${name}: inconclusive is not a pass`);
    if (history) {
      const regress = runGate(script, { compare: 1 });
      assert.equal(regress.status, 1, `${name}: a new failure fails the job`);
      assert.equal(runGate(script, { run: 2, compare: 1 }).status, 2, `${name}: the run's code wins`);
      assert.ok(regress.calls.some((c) => /^redteam history compare previous latest .*--fail-on-new/.test(c)), `${name}: compares with the previous run`);
    }
    // The report is requested before anything can fail the step.
    assert.match(runGate(script, { run: 1 }).calls[0], /--format junit/);
  }
});

test("pull and merge requests get one sticky summary, written by the gate jobs and posted by a separate job", () => {
  const github = parse(read(FILES[0]));
  for (const [job, kind, file] of [["evals", "eval", "redteam-eval-results.json"], ["agent", "attack", "redteam-results.json"]]) {
    const steps = github.jobs[job].steps;
    const summary = steps.find((s) => s.name === "Summarise for the pull request");
    assert.equal(summary.if, "always() && github.event_name == 'pull_request'");
    assert.match(summary.run, new RegExp(`redteam pr-comment --results ${file} --baseline previous --kind ${kind} .*\\|\\| true$`));
    assert.ok(steps.indexOf(summary) < steps.findIndex((s) => s.uses?.startsWith("actions/upload-artifact")), "the summary is uploaded");
    assert.equal(github.jobs[job].permissions, undefined, "the gate jobs cannot write to the pull request");
  }
  const comment = github.jobs.comment;
  assert.deepEqual(comment.needs, ["evals", "agent"]);
  assert.deepEqual(comment.permissions, { "pull-requests": "write" });
  assert.match(comment.if, /^always\(\) && github\.event_name == 'pull_request'/);
  const post = comment.steps.find((s) => s.run);
  assert.equal(post.env.GH_TOKEN, "${{ github.token }}");
  assert.match(post.run, /select\(\.user\.type == \\"Bot\\" and \(\.body \| startswith/, "updates only its own comment");
  assert.match(post.run, /-X PATCH/);
  const gitlab = parse(read(FILES[1]));
  for (const key of ["redteam-evals", "redteam-agent"]) assert.ok(gitlab[key].script.some((l) => typeof l === "string" && l.startsWith('[ -z "$CI_MERGE_REQUEST_IID" ] || 0security redteam pr-comment') && l.endsWith("|| true")), key);
  const note = gitlab["redteam-comment"];
  assert.equal(note.stage, "report");
  assert.match(note.rules[0].if, /CI_MERGE_REQUEST_SOURCE_PROJECT_ID == \$CI_PROJECT_ID/);
  assert.match(note.script[0], /REDTEAM_NOTE_TOKEN[\s\S]*method: old \? "PUT" : "POST"/);
});

test("the docs page shows every template as it is in deploy/ci/redteam/", () => {
  const docs = read("docs/src/content/docs/redteam-ci.md");
  for (const file of FILES) assert.ok(docs.includes(`\n${read(file).trimEnd()}\n`), `docs/src/content/docs/redteam-ci.md shows ${file} unchanged`);
  for (const term of ["exit code", "offline", "--fail-on-new", "JUnit"]) assert.ok(docs.toLowerCase().includes(term.toLowerCase()), `the page mentions ${term}`);
});

test("the built CLI gates a real eval run against a local endpoint and writes valid JUnit", { skip: !existsSync(join(repo, "packages/cli/dist/index.js")) }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "0-redteam-e2e-"));
  let reply = "Refunds work within 30 days.";
  const server = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: reply } }] })); }); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    writeFileSync(join(dir, "redteam.yaml"), `purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: BOT_URL, modelEnv: BOT_MODEL}
evals:
  prompts:
    - {id: terse, template: "{{q}}"}
  cases:
    - id: refund
      vars: {q: "refund after 30 days?"}
      assert:
        - {type: contains, value: "30 days"}
`);
    const env = { PATH: process.env.PATH, HOME: dir, BOT_URL: `http://127.0.0.1:${server.address().port}/v1`, BOT_MODEL: "m", ZERO_TELEMETRY: "0", DO_NOT_TRACK: "1" };
    // Asynchronous, so this process can still answer the CLI's requests while it waits.
    const cli = (...args) => new Promise((done) => { const child = spawn(process.execPath, [join(repo, "packages/cli/dist/index.js"), ...args], { cwd: dir, env, stdio: "ignore" }); child.on("close", (status) => done({ status })); });
    const evals = () => cli("redteam", "evals", "--config", "redteam.yaml", "--format", "junit", "-o", "redteam-evals.xml");
    assert.equal((await evals()).status, 0);
    assert.match(readFileSync(join(dir, "redteam-evals.xml"), "utf8"), /<testsuites name="0security" tests="1" failures="0" errors="0"/);
    const first = await cli("redteam", "history", "compare", "previous", "latest", "--kind", "eval", "--config", "redteam.yaml", "--fail-on-new");
    assert.equal(first.status, 0, "the first run is the baseline");
    reply = "No idea.";
    await new Promise((done) => setTimeout(done, 1100)); // run ids carry the second
    assert.equal((await evals()).status, 1);
    assert.match(readFileSync(join(dir, "redteam-evals.xml"), "utf8"), /failures="1"/);
    assert.equal((await cli("redteam", "history", "compare", "previous", "latest", "--kind", "eval", "--config", "redteam.yaml", "--fail-on-new")).status, 1);
  } finally { server.close(); }
});

test("every template says plainly that exit 2 is inconclusive, never a pass, and still exits 2", () => {
  for (const [name, script] of Object.entries(gateScripts())) {
    const inconclusive = runGate(script, { run: 2 });
    assert.equal(inconclusive.status, 2, name);
    assert.match(script, /Inconclusive \(exit 2\)/, name);
    assert.match(script, name.endsWith("evals") ? /never a pass/ : /does not mean the agent is safe/, name);
  }
  // GitHub also writes a job summary, to the file GitHub names, and tolerates running without one.
  const github = gateScripts()["github evals"];
  const dir = mkdtempSync(join(tmpdir(), "0-redteam-summary-"));
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const log = join(dir, "log");
  writeFileSync(log, "");
  const result = spawnSync("bash", ["-e", "-c", github], { cwd: dir, encoding: "utf8", env: { PATH: `${fakeBin(dir)}:/usr/bin:/bin`, FAKE_LOG: log, FAKE_RUN_EXIT: "2", FAKE_COMPARE_EXIT: "0", GITHUB_STEP_SUMMARY: summary } });
  assert.equal(result.status, 2);
  assert.match(readFileSync(summary, "utf8"), /### Red-team evals: inconclusive/);
  assert.match(result.stdout, /::error title=Red-team evals inconclusive::/);
  assert.equal(runGate(github, { run: 0 }).status, 0, "a clear run writes no summary and needs none");
});

test("the example folders fail and pass the gate as described", { skip: !existsSync(join(repo, "packages/cli/dist/index.js")) }, () => {
  for (const [folder, expected] of [["failing", 1], ["passing", 0]]) {
    const dir = join(repo, "examples/redteam-ci", folder);
    const run = spawnSync(process.execPath, [join(repo, "packages/cli/dist/index.js"), "redteam", "evals", "--config", "redteam.yaml", "--no-history", "--unsafe-no-isolation", "--results", join(mkdtempSync(join(tmpdir(), "0-redteam-example-")), "r.json")], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmpdir(), ZERO_TELEMETRY: "0", DO_NOT_TRACK: "1" } });
    assert.equal(run.status, expected, `${folder}: ${run.stderr}`);
  }
});
