import assert from "node:assert/strict";
import { test } from "node:test";
import { GROUPS, cliShard, runGroup, timedCommand } from "./run-checks.mjs";

test("a failing check does not hide the checks after it", async () => {
  const seen = [];
  const quiet = console.log;
  const quietErr = console.error;
  console.log = () => {};
  console.error = () => {};
  let result;
  try {
    result = await runGroup("packages", (cmd) => (seen.push(cmd), seen.length === 1 ? 1 : 0));
  } finally {
    console.log = quiet;
    console.error = quietErr;
  }
  assert.equal(seen.length, GROUPS.packages.length);
  assert.deepEqual(result.failed, [GROUPS.packages[0]]);
});

test("an unknown group is an error", () => assert.rejects(runGroup("nope"), /unknown check group/));

test("timings are opt-in and only for the two package suites", () => {
  assert.equal(timedCommand("pnpm --filter @0/cli test", undefined), "pnpm --filter @0/cli test");
  assert.equal(
    timedCommand("pnpm --filter @0/cli test", "/tmp/t"),
    "pnpm --filter @0/cli exec vitest run --reporter=default --reporter=json --outputFile.json=/tmp/t/cli.json",
  );
  assert.equal(
    timedCommand("pnpm --filter @0/web test", "out/timings"),
    "pnpm --filter @0/web exec vitest run --reporter=default --reporter=json --outputFile.json=out/timings/web.json",
  );
  assert.equal(timedCommand("pnpm check:architecture", "/tmp/t"), "pnpm check:architecture");
});

test("a timings directory that is not a plain path is ignored", () => {
  for (const bad of ["", "${{ runner.temp }}/t", "/tmp/a b", "/tmp/t; rm -rf /", "$(id)", "/tmp/`id`"]) {
    assert.equal(timedCommand("pnpm --filter @0/cli test", bad), "pnpm --filter @0/cli test", JSON.stringify(bad));
  }
});

test("failures are still reported under the original command name", async () => {
  const seen = [];
  const quiet = console.log, quietErr = console.error;
  console.log = () => {}; console.error = () => {};
  let result;
  const old = process.env.TEST_TIMINGS_DIR;
  process.env.TEST_TIMINGS_DIR = "/tmp/t";
  try {
    result = await runGroup("packages", (cmd) => (seen.push(cmd), seen.length === 1 ? 1 : 0));
  } finally {
    console.log = quiet; console.error = quietErr;
    if (old === undefined) delete process.env.TEST_TIMINGS_DIR; else process.env.TEST_TIMINGS_DIR = old;
  }
  assert.match(seen[0], /exec vitest run .*--outputFile\.json=\/tmp\/t\/cli\.json/);
  assert.deepEqual(result.failed, [GROUPS.packages[0]]);
});

test("CLI_SHARD runs one vitest slice of the CLI suite and names its timing report after it", () => {
  assert.equal(
    timedCommand("pnpm --filter @0/cli test", undefined, { index: "2", count: "3" }),
    "pnpm --filter @0/cli exec vitest run --shard=2/3",
  );
  assert.equal(
    timedCommand("pnpm --filter @0/cli test", "/tmp/t", { index: "2", count: "3" }),
    "pnpm --filter @0/cli exec vitest run --shard=2/3 --reporter=default --reporter=json --outputFile.json=/tmp/t/cli-2.json",
  );
  assert.equal(timedCommand("pnpm --filter @0/web test", undefined, { index: "2", count: "3" }), "pnpm --filter @0/web test");
});

test("cliShard accepts only n/m with 1 <= n <= m", () => {
  assert.deepEqual(cliShard("2/3"), { index: "2", count: "3" });
  for (const bad of [undefined, "", "0/3", "4/3", "a/b", "1/3; rm -rf /", "1"]) assert.equal(cliShard(bad), null, String(bad));
});

test("browser checks run four at a time, then the dashboard suite runs alone", async () => {
  const seen = [];
  let active = 0, peak = 0;
  const result = await runGroup("browser", async (cmd) => {
    if (cmd === "pnpm test:dashboard") assert.equal(active, 0);
    seen.push(cmd);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return cmd === GROUPS.browser[0] || cmd === "pnpm test:dashboard" ? 1 : 0;
  });
  assert.equal(peak, 4);
  assert.deepEqual(seen, GROUPS.browser);
  assert.deepEqual(result.failed, [GROUPS.browser[0], "pnpm test:dashboard"]);
});
