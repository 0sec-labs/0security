import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatProposedMatchersYaml, loadMatcherFile, parseMatcherConfig } from "@0/engine";
import { proposeMatchersFromUnmatched } from "./proposed-matchers.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "propose-matchers-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("proposeMatchersFromUnmatched", () => {
  it("derives pathMatchers from inventory other files and round-trips the formatter", () => {
    const dir = temp();
    mkdirSync(join(dir, "custom/handlers"), { recursive: true });
    writeFileSync(join(dir, "custom/handlers/a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "custom/handlers/b.ts"), "export const b = 2;\n");
    writeFileSync(join(dir, "app.ts"), "app.get('/x', h);\n");

    const proposal = proposeMatchersFromUnmatched(dir);
    expect(proposal.pathMatchers?.some(item => item.pathPattern.includes("custom/handlers"))).toBe(true);
    const yaml = formatProposedMatchersYaml(proposal);
    expect(parseMatcherConfig(yaml, "yaml").pathMatchers.length).toBeGreaterThan(0);
    const file = join(dir, "out.yaml");
    writeFileSync(file, yaml);
    expect(loadMatcherFile(file).pathMatchers.length).toBeGreaterThan(0);
  });

  it("returns no pathMatchers when every source file already matched a built-in", () => {
    const dir = temp();
    writeFileSync(join(dir, "app.ts"), "app.get('/x', h);\n");
    expect(proposeMatchersFromUnmatched(dir)).toEqual({ lineMatchers: [], pathMatchers: [] });
  });
});
