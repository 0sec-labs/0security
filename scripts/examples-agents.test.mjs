import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agentsDir = join(repo, "examples/agents");
const frameworks = readdirSync(agentsDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && !entry.name.startsWith("_"))
  .map(entry => entry.name)
  .sort();

test("the agent examples share one harness file instead of per-framework copies", () => {
  assert.ok(frameworks.length >= 8, `expected the framework example folders, found ${frameworks.join(", ")}`);
  assert.ok(existsSync(join(agentsDir, "_shared/harness.py")), "examples/agents/_shared/harness.py must exist");
  for (const framework of frameworks) {
    assert.ok(!existsSync(join(agentsDir, framework, "harness.py")), `${framework}/harness.py must not reintroduce a copy of _shared/harness.py`);
    const agent = readFileSync(join(agentsDir, framework, "agent.py"), "utf8");
    assert.match(agent, /Path\(__file__\)\.resolve\(\)\.parent\.parent \/ "_shared"/, `${framework}/agent.py must load the harness from ../_shared`);
    assert.match(agent, /^import harness\b/m, `${framework}/agent.py must import harness`);
  }
});
