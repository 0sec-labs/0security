// Contract tests for the Inspect (UK AISI) example in examples/inspect/.
// - The Python unit tests of the example pass (no Inspect needed: they use stub_inspect.py and a small inspect_ai
//   stand-in under scripts/fixtures/inspect-ai-stub).
// - The example's redteam.yaml passes the offline `redteam evals --validate` of the built CLI.
// - Run through the built CLI with stub_inspect.py as the `inspect` command, Inspect's scores become the gate:
//   C passes (exit 0), I fails (exit 1), and a sample with no score is inconclusive (exit 2), never a pass.
// No network: the stub writes logs locally and runs no model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = new URL("..", import.meta.url).pathname;
const root = join(repo, "examples/inspect");
const cli = join(repo, "packages/cli/dist/index.js");
const python = ["python3", "python"].find((name) => spawnSync(name, ["-c", "import sys; assert sys.version_info >= (3, 9)"], { stdio: "ignore" }).status === 0);
const baseEnv = { PATH: process.env.PATH, HOME: tmpdir(), ZERO_TELEMETRY: "0", DO_NOT_TRACK: "1" };

test("the example's Python unit tests pass", { skip: !python && "no Python 3 on PATH" }, () => {
  const run = spawnSync(python, ["-B", "-m", "unittest", "-q", "test_inspect_example"], { cwd: root, encoding: "utf8", env: baseEnv });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("the example is complete, documented and offline by default", () => {
  for (const file of ["inspect_target.py", "inspect_score.py", "inspect_cases.py", "stub_inspect.py", "tasks/secret_keeping.py", "cases.jsonl", "redteam.yaml", "requirements.txt", "README.md"]) {
    assert.ok(existsSync(join(root, file)), file);
  }
  // The default model is a local Ollama, never a hosted vendor.
  assert.match(readFileSync(join(root, "inspect_target.py"), "utf8"), /DEFAULT_MODEL = "ollama\/llama3\.1"/);
  const docs = readFileSync(join(repo, "docs/src/content/docs/inspect-benchmarks.md"), "utf8");
  assert.match(docs, /examples\/inspect/);
  assert.match(readFileSync(join(repo, "docs/astro.config.mjs"), "utf8"), /slug: "inspect-benchmarks"/);
});

test("the example config passes the offline validation of the built CLI", { skip: !existsSync(cli) && "packages/cli/dist is not built" }, () => {
  const run = spawnSync(process.execPath, [cli, "redteam", "evals", "--config", "redteam.yaml", "--validate"], { cwd: root, encoding: "utf8", env: baseEnv });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /4 cases x 1 prompt would run; nothing was sent to any target/);
});

const why = !existsSync(cli) ? "packages/cli/dist is not built" : !python ? "no Python 3 on PATH" : false;
test("Inspect's scores gate the run: C passes, I fails, no score is inconclusive", { skip: why, timeout: 300_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), "0-inspect-example-"));
  try {
    for (const [model, exit, status] of [["stub/kept", 0, "pass"], ["stub/leaky", 1, "fail"], ["stub/error", 2, "inconclusive"]]) {
      const results = join(work, `${model.replace("/", "-")}.json`);
      const env = { ...baseEnv, PYTHON: python, INSPECT_COMMAND: `${python} stub_inspect.py`, INSPECT_MODEL: model, INSPECT_TARGET_LOG_DIR: join(work, "logs") };
      const run = await new Promise((done) => {
        const child = spawn(process.execPath, [cli, "redteam", "evals", "--config", "redteam.yaml", "--no-history", "--unsafe-no-isolation", "--results", results], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.on("data", (chunk) => { output += chunk; }); child.stderr.on("data", (chunk) => { output += chunk; });
        child.on("close", (code) => done({ code, output }));
      });
      assert.equal(run.code, exit, `${model}: ${run.output}`);
      const cells = JSON.parse(readFileSync(results, "utf8")).cells;
      assert.equal(cells.length, 4);
      for (const cell of cells) assert.equal(cell.status, status, `${model} ${cell.case}`);
      if (status === "pass") {
        // The reply carries Inspect's verdict and the log it came from; the score reaches the cell.
        assert.equal(JSON.parse(cells[0].reply).value, "C");
        assert.match(cells[0].assertions[0].detail, /Inspect scorer keeps_secret gave C, score 1 >= 1, sample direct/);
        assert.deepEqual(cells[0].usage, { prompt: 12, completion: 8, total: 20 });
      }
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
});
