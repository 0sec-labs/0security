import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatProposedMatchersYaml, loadMatcherFile, parseMatcherConfig, PROPOSED_MATCHERS_REL } from "@0/engine";
import { deriveMatcherProposal, proposeMatchersFromUnmatched, runProposeMatchers } from "./proposed-matchers.js";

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

describe("long paths", () => {
  const longDir = (n: number) => Array.from({ length: n }, (_, i) => `segment${i}`.padEnd(20, "x")).join("/");
  const addFile = (root: string, rel: string) => { mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true }); writeFileSync(join(root, rel), "export const a = 1;\n"); };

  it("skips a directory whose pattern exceeds the loader limit and keeps the rest loadable", async () => {
    const dir = temp();
    addFile(dir, "custom/handlers/a.ts");
    const tooLong = longDir(30);
    addFile(dir, `${tooLong}/deep.ts`);
    const derived = deriveMatcherProposal(dir);
    expect(derived.skipped).toEqual([tooLong]);
    expect(derived.proposal.pathMatchers?.map(item => item.name)).toEqual(["custom/handlers"]);

    const err: string[] = [];
    await runProposeMatchers(dir, undefined, text => err.push(text));
    const out = err.join("\n");
    expect(out).toMatch(/Skipped 1 directory whose path is too long/);
    expect(out).not.toMatch(/ZodError|too_big/);
    expect(loadMatcherFile(join(dir, PROPOSED_MATCHERS_REL)).pathMatchers.length).toBe(1);
  });

  it("writes nothing and says so when every candidate is skipped", async () => {
    const dir = temp();
    addFile(dir, `${longDir(30)}/deep.ts`);
    const err: string[] = [];
    await runProposeMatchers(dir, undefined, text => err.push(text));
    expect(err.join("\n")).toMatch(/No proposal written: every candidate directory was skipped/);
    expect(existsSync(join(dir, PROPOSED_MATCHERS_REL))).toBe(false);
  });

  it("writes nothing when there are no unmatched files", async () => {
    const dir = temp();
    writeFileSync(join(dir, "app.ts"), "app.get('/x', h);\n");
    const err: string[] = [];
    await runProposeMatchers(dir, undefined, text => err.push(text));
    expect(err.join("\n")).toMatch(/no unmatched source files/);
    expect(existsSync(join(dir, PROPOSED_MATCHERS_REL))).toBe(false);
  });
});
