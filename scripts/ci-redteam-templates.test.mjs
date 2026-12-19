// Contract tests for the red-team CI gate templates in deploy/ci/redteam/ (GitHub Actions, GitLab CI, Bitbucket Pipelines,
// Jenkins, Azure Pipelines, CircleCI, Travis CI and AWS CodeBuild).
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
// Templates for the other CI systems: each runs the same gate lines as the GitHub template, with history, JUnit and SARIF.
const MORE = {
  jenkins: "deploy/ci/redteam/Jenkinsfile",
  azure: "deploy/ci/redteam/azure-pipelines.yml",
  circleci: "deploy/ci/redteam/circleci-config.yml",
  travis: "deploy/ci/redteam/travis.yml",
  codebuild: "deploy/ci/redteam/buildspec.yml",
};
const ALL = [...FILES, ...Object.values(MORE)];
/** The body of a `(` ... `)` subshell block: the lines between the first line that is `(` and the last line that starts with `)`. */
const subshellBody = (block) => { const lines = block.split("\n"); return lines.slice(lines.indexOf("(") + 1, lines.findLastIndex((l) => l.startsWith(")"))).join("\n"); };
/** The shell scripts of the Jenkinsfile's `sh '''...'''` steps. */
const jenkinsScripts = () => [...read(MORE.jenkins).matchAll(/sh '''\n([\s\S]*?)'''/g)].map((m) => m[1]);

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
    ...moreGateScripts(),
  };
}

function moreGateScripts() {
  const jenkins = jenkinsScripts();
  const azure = parse(read(MORE.azure)).jobs;
  const circle = parse(read(MORE.circleci)).jobs;
  const travis = parse(read(MORE.travis)).jobs.include;
  const codebuild = parse(read(MORE.codebuild)).phases.build.commands;
  const azureGate = (job) => job.steps.find((s) => s.displayName?.startsWith("Run the")).bash;
  const circleGate = (job) => job.steps.find((s) => s.run?.name?.startsWith("Run the")).run.command;
  return {
    "jenkins evals": jenkins.find((s) => s.includes("redteam evals --config")),
    "jenkins agent": jenkins.find((s) => s.includes("redteam run --config")),
    "azure evals": azureGate(azure[0]),
    "azure agent": azureGate(azure[1]),
    "circleci evals": circleGate(circle["redteam-evals"]),
    "circleci agent": circleGate(circle["redteam-agent"]),
    "travis evals": travis[0].script[0],
    "travis agent": travis[1].script[0],
    "codebuild evals": subshellBody(codebuild[0]),
    "codebuild agent": subshellBody(codebuild[1]),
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
  for (const file of ALL) {
    const text = read(file);
    if (file.endsWith(".yml")) parse(text);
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
  for (const file of ALL) assert.ok(docs.includes(`\n${read(file).trimEnd()}\n`), `docs/src/content/docs/redteam-ci.md shows ${file} unchanged`);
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

// ---- Jenkins, Azure Pipelines, CircleCI, Travis CI and AWS CodeBuild ----

/** The gate lines of a script: the run, the comparison and the two exits, without comments, guards or the platform's error prefix. */
const gateLines = (script) => script.split("\n").map((l) => l.trim()).filter((l) => /^(code=0;|cmp=0;|\[ "\$code" -eq 0 \]|exit "\$cmp")/.test(l));

test("the other templates run exactly the GitHub template's gate lines", () => {
  const scripts = gateScripts();
  for (const name of Object.keys(moreGateScripts())) {
    const github = gateLines(scripts[`github ${name.split(" ")[1]}`]);
    assert.equal(github.length, 4);
    assert.deepEqual(gateLines(scripts[name]), github, name);
  }
});

test("the other templates keep the run history, the JUnit report and a SARIF file, even when the gate fails", () => {
  const jenkins = read(MORE.jenkins);
  assert.match(jenkins, /cp -R "\$history\/\." \.redteam\/runs\//, "restores the history");
  assert.match(jenkins, /\[ "\$\{BRANCH_NAME:-\}" = main \][^\n]*cp -R \.redteam\/runs\/\. "\$history\/"/, "only main saves the history");
  assert.match(jenkins, /post \{\n\s+always \{[\s\S]*junit allowEmptyResults: true, testResults: 'redteam-evals\.xml, redteam-run\.xml'[\s\S]*archiveArtifacts[^\n]*redteam-run\.sarif/);
  assert.equal((jenkins.match(/catchError\(buildResult: 'FAILURE', stageResult: 'FAILURE'\)/g) ?? []).length, 2, "a failed evals gate does not skip the agent gate");

  const azure = parse(read(MORE.azure));
  assert.deepEqual(azure.trigger.branches.include, ["main"]);
  for (const [job, xml] of [[azure.jobs[0], "redteam-evals.xml"], [azure.jobs[1], "redteam-run.xml"]]) {
    const cache = job.steps.find((s) => s.task === "Cache@2");
    assert.equal(cache.inputs.path, "$(System.DefaultWorkingDirectory)/.redteam/runs");
    assert.ok(cache.inputs.key.startsWith(`${cache.inputs.restoreKeys} | `), "the key is unique per build and restores the newest by prefix");
    const junit = job.steps.find((s) => s.task === "PublishTestResults@2");
    assert.equal(junit.condition, "always()");
    assert.equal(junit.inputs.testResultsFiles, xml);
    assert.equal(job.steps.find((s) => s.publish).condition, "always()");
    assert.equal(job.steps.find((s) => s.displayName?.startsWith("Install")).env, undefined, "the install step sees no secret");
  }
  assert.ok(azure.jobs[1].steps.some((s) => s.condition === "always()" && /redteam report redteam-results\.json --format sarif -o redteam-run\.sarif \|\| true/.test(s.bash ?? "")));

  const circle = parse(read(MORE.circleci)).jobs;
  for (const [key, xml] of [["redteam-evals", "redteam-evals.xml"], ["redteam-agent", "redteam-run.xml"]]) {
    const steps = circle[key].steps;
    assert.deepEqual(steps.find((s) => s.restore_cache).restore_cache.keys, [`${key}-{{ .Branch }}-`, `${key}-main-`]);
    const save = steps.find((s) => s.save_cache).save_cache;
    assert.equal(save.when, "always");
    assert.deepEqual(save.paths, [".redteam/runs"]);
    assert.equal(steps.find((s) => s.store_test_results).store_test_results.path, xml);
  }
  assert.ok(circle["redteam-agent"].steps.some((s) => s.run?.when === "always" && /--format sarif -o redteam-run\.sarif \|\| true/.test(s.run.command)));

  const travis = parse(read(MORE.travis));
  assert.deepEqual(travis.cache.directories, [".redteam/runs"]);
  assert.notEqual(travis.jobs.include[0].env, travis.jobs.include[1].env, "each job keeps its own cache");
  for (const job of travis.jobs.include) for (const line of job.script) assert.ok(line.startsWith("(\n") && line.trimEnd().endsWith("\n)"), "a gate never exits the build session");
  assert.ok(travis.before_install[0].startsWith("(\nset -e\n"), "the install runs in a subshell and stops on a bad checksum");
  assert.ok(travis.jobs.include[1].after_script.some((l) => /--format sarif -o redteam-run\.sarif \|\| true/.test(l)));

  const codebuild = parse(read(MORE.codebuild));
  assert.deepEqual(codebuild.cache.paths, [".redteam/runs/**/*"]);
  assert.deepEqual(Object.values(codebuild.reports).map((r) => [r.files, r["file-format"]]), [[["redteam-evals.xml"], "JUNITXML"], [["redteam-run.xml"], "JUNITXML"]]);
  assert.ok(codebuild.artifacts.files.includes("redteam-run.sarif"));
  assert.match(codebuild.phases.post_build.commands[0], /--format sarif -o redteam-run\.sarif \|\| true/);
});

test("the other templates skip fork pull requests", () => {
  assert.match(read(MORE.jenkins), /when \{ allOf \{ anyOf \{ branch 'main'; changeRequest\(\) \}; expression \{ !env\.CHANGE_FORK \} \} \}/);
  for (const job of parse(read(MORE.azure)).jobs) assert.equal(job.condition, "ne(variables['System.PullRequest.IsFork'], 'True')");
  assert.match(read(MORE.circleci), /if \[ -n "\$\{CIRCLE_PR_REPONAME:-\}" \]; then [^\n]*circleci-agent step halt; fi/);
  for (const name of ["travis evals", "travis agent"]) {
    const script = gateScripts()[name];
    const fork = runGate(script.replace("(\n", '(\nTRAVIS_PULL_REQUEST=7 TRAVIS_PULL_REQUEST_SLUG=evil/r TRAVIS_REPO_SLUG=o/r\n'), { run: 1 });
    assert.deepEqual([fork.status, fork.calls], [0, []], `${name}: a fork pull request runs nothing`);
    const same = runGate(script.replace("(\n", '(\nTRAVIS_PULL_REQUEST=7 TRAVIS_PULL_REQUEST_SLUG=o/r TRAVIS_REPO_SLUG=o/r\n'), { run: 1 });
    assert.equal(same.status, 1, `${name}: a pull request from the repository runs the gate`);
  }
});

test("CodeBuild runs both gates and fails with the first failing gate's code", () => {
  const commands = parse(read(MORE.codebuild)).phases.build.commands;
  const script = commands.join("\n");
  for (const [run, expected] of [[0, 0], [1, 1], [2, 2]]) {
    const result = runGate(script, { run });
    assert.equal(result.status, expected, `run exit ${run}`);
    assert.equal(result.calls.filter((c) => /^redteam (evals|run) /.test(c)).length, 2, "the agent gate runs after a failed evals gate");
  }
  assert.equal(runGate(script, { compare: 1 }).status, 1, "a new failure fails the build");
});

test("the red-team templates pass yamllint with the folder's settings", { skip: spawnSync("yamllint", ["--version"]).status !== 0 && "yamllint is not installed" }, () => {
  const lint = spawnSync("yamllint", ["-f", "parsable", "-c", join(repo, "deploy/ci/redteam/.yamllint.yml"), join(repo, "deploy/ci/redteam")], { encoding: "utf8" });
  assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

test("CodeBuild publishes only an opted-in PR verdict and preserves the gate on permission errors", () => {
  const script = parse(read(MORE.codebuild)).phases.build.commands.join("\n");
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  const bin = fakeBin(dir);
  const log = join(dir, "summary");
  writeFileSync(join(bin, "aws"), '#!/bin/bash\necho "$*" >> "$SUMMARY"\nexit 1\n', { mode: 0o755 });
  const env = { PATH: bin + ":/usr/bin:/bin", FAKE_LOG: join(dir, "calls"), FAKE_RUN_EXIT: "1", SUMMARY: log,
    PR_ID: "12", PR_REPOSITORY: "project", PR_BASE: "a".repeat(40), CODEBUILD_RESOLVED_SOURCE_VERSION: "b".repeat(40), SECRET: "sensitive" };
  const run = overrides => spawnSync("bash", ["-e", "-c", script], { cwd: dir, encoding: "utf8", env: { ...env, ...overrides } });
  run({});
  run({ PUBLISH_EVAL_SUMMARY: "true", PR_ID: "" });
  run({ PUBLISH_EVAL_SUMMARY: "true", PR_BASE: "wrong" });
  assert.equal(existsSync(log), false);
  const result = run({ PUBLISH_EVAL_SUMMARY: "true" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Check CodeCommit permissions/);
  const summary = readFileSync(log, "utf8");
  assert.match(summary, /--pull-request-id 12 .*--content Evaluation gate: failed/);
  assert.doesNotMatch(summary, /sensitive/);
});
