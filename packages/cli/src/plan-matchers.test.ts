import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory } from "@0/engine";
import { planScan } from "./scan-plan.js";
import { planOutput } from "./plan-matchers.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "zero-plan-matchers-"));
  dirs.push(dir);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.py"), "def helper():\n    pass\n\nhandle_job('x')\n");
  writeFileSync(join(dir, "src", "b.py"), "handle_job('y')\n");
  writeFileSync(join(dir, "matchers.json"), JSON.stringify({
    lineMatchers: [
      { kind: "queue-consumer", linePattern: "^handle_job\\('([a-z]+)'\\)", nameTemplate: "${1}", examples: { match: ["handle_job('x')"], noMatch: ["def helper():"] } },
      { kind: "cli-main", linePattern: "^never_here\\(", examples: { match: ["never_here("], noMatch: ["x"] } },
    ],
  }));
  return dir;
}
const planOf = (inventory: ReturnType<typeof buildInventory>, dir: string) => planScan(inventory, { folder: dir, batchSize: 20, batchesMode: "auto", budgetUsd: 5 });

describe("scan --plan custom matchers", () => {
  it("lists what each operator matcher found, in text and JSON", () => {
    const dir = folder();
    const inventory = buildInventory(dir, { matchersFile: join(dir, "matchers.json") });
    const text = planOutput(planOf(inventory, dir), inventory, false);
    expect(text).toContain("Custom matchers:");
    expect(text).toContain("lineMatchers[0] (queue-consumer): 2 units in 2 files (src/a.py, src/b.py)");
    expect(text).toContain("lineMatchers[1] (cli-main): 0 units in 0 files (no match");
    const json = JSON.parse(planOutput(planOf(inventory, dir), inventory, true));
    expect(json.customMatchers[0]).toMatchObject({ kind: "queue-consumer", units: 2, files: 2, samples: ["src/a.py", "src/b.py"] });
  });

  it("is absent without operator matchers", () => {
    const dir = folder();
    const inventory = buildInventory(dir);
    expect(planOutput(planOf(inventory, dir), inventory, false)).not.toContain("Custom matchers");
    expect(JSON.parse(planOutput(planOf(inventory, dir), inventory, true))).not.toHaveProperty("customMatchers");
  });
});
