import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inventoryOptions, matcherFlags } from "../../inventory-options.js";
import { runScan, type ScanDeps } from "../scan.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-matchers-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

const MATCHERS = JSON.stringify({ version: 1, lineMatchers: [{ kind: "cron", exts: ["ts"], linePattern: "\\bticker\\(", examples: { match: ["ticker(1)"], noMatch: ["tick(1)"] } }] });

/** A folder whose own files try to turn the matchers on in every way a repository could. */
function repo(): string {
  const dir = temp();
  mkdirSync(join(dir, ".0"));
  writeFileSync(join(dir, ".0/matchers.json"), MATCHERS);
  writeFileSync(join(dir, ".0/config.json"), JSON.stringify({ repoMatchers: true, matchers: ".0/matchers.json" }));
  writeFileSync(join(dir, "0.config.json"), JSON.stringify({ repoMatchers: true, matchers: ".0/matchers.json" }));
  writeFileSync(join(dir, "app.ts"), "ticker(5);\napp.get('/a', h);\n");
  return dir;
}

function fakes() {
  const out: string[] = [];
  const err: string[] = [];
  const open = vi.fn(async () => ({ request: vi.fn(), dispose: vi.fn() }) as never);
  const deps = { open, out: (text: string) => { out.push(String(text)); }, err: (text: string) => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"), writeBytes: vi.fn(), startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []) } as unknown as ScanDeps;
  return { deps, out, err, open };
}
const options = (extra: Record<string, unknown> = {}) => ({ budget: "5", format: "json", timeout: "60", skill: "scan", passes: "1", batches: "off", plan: true, ...extra }) as never;
const planOf = async (dir: string, extra: Record<string, unknown> = {}) => {
  const { deps, out, err } = fakes();
  await runScan(dir, options(extra), deps);
  return { plan: out.length ? JSON.parse(out.join("")) : undefined, err: err.join("\n") };
};

describe("--matchers and --repo-matchers", () => {
  it("add nothing unless the flags are typed: repository files and config cannot enable them", async () => {
    const dir = repo();
    const off = await planOf(dir);
    expect(off.plan.byKind).toEqual({ "http-route": 1 });
    expect(off.err).not.toMatch(/matchers/);
  });

  it("--repo-matchers reads .0/matchers.json of the folder and warns", async () => {
    const on = await planOf(repo(), { repoMatchers: true });
    expect(on.plan.byKind).toMatchObject({ cron: 1, "http-route": 1 });
    expect(on.err).toMatch(/--repo-matchers reads \.0\/matchers\.yaml.*pull request/);
  });

  it("--matchers <file> reads the operator's file from outside the folder", async () => {
    const file = join(temp(), "ops.json");
    writeFileSync(file, MATCHERS);
    const on = await planOf(repo(), { matchers: file });
    expect(on.plan.byKind).toMatchObject({ cron: 1 });
    expect(on.err).not.toMatch(/warning/);
  });

  it("a bad file is a usage error before anything starts", async () => {
    const bad = join(temp(), "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 1, lineMatchers: [{ kind: "exec", linePattern: ".*", examples: { match: ["a"], noMatch: ["b"] } }] }));
    const { deps, err, open } = fakes();
    await runScan(repo(), options({ matchers: bad, plan: false }), deps);
    expect(process.exitCode).toBe(2);
    expect(err.join("\n")).toMatch(/--matchers .*Unsafe regular expression/);
    expect(open).not.toHaveBeenCalled();
  });

  it("the inventory options come from the flags alone", () => {
    expect(matcherFlags({})).toEqual({});
    expect(inventoryOptions(undefined, {})).toEqual({});
    expect(inventoryOptions(["a.ts"], { matchers: "/x/m.json", repoMatchers: true })).toEqual({ only: new Set(["a.ts"]), matchersFile: "/x/m.json", includeRepoMatchers: true });
    expect(matcherFlags({ matchers: "/x/m.json", repoMatchers: false, ...({ other: 1 } as object) })).toEqual({ matchers: "/x/m.json" });
  });
});
