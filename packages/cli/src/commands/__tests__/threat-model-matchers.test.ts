import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultThreatModelDeps, runThreatModel, type ThreatModelDeps } from "../threat-model.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "tm-matchers-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

const MATCHERS = JSON.stringify({ version: 1, lineMatchers: [{ kind: "cron", exts: ["ts"], linePattern: "\\bticker\\(", examples: { match: ["ticker(1)"], noMatch: ["tick(1)"] } }] });
function repo(): string {
  const dir = temp();
  mkdirSync(join(dir, ".0"));
  writeFileSync(join(dir, ".0/matchers.json"), MATCHERS);
  writeFileSync(join(dir, "app.ts"), `${Array.from({ length: 60 }, (_, i) => `ticker(${i});`).join("\n")}\napp.get('/a', h);\n`);
  return dir;
}
const options = (extra: Record<string, unknown> = {}) => ({ budget: "3", timeout: "60", interview: true, scan: true, ...extra }) as never;
function deps(extra: Partial<ThreatModelDeps> = {}) {
  const err: string[] = [];
  const open = vi.fn(async () => { throw new Error("no model call expected"); });
  const d = { ...defaultThreatModelDeps, open: open as never, err: (t: string) => { err.push(t); }, out: () => {}, isTTY: () => true, startConsole: vi.fn(async () => () => {}), ...extra } as ThreatModelDeps;
  return { d, err, open };
}

describe("threat-model --matchers and --repo-matchers", () => {
  it("without the flags, .0/matchers.json of the folder is not loaded; --repo-matchers adds its entry points", () => {
    const dir = repo();
    const plain = defaultThreatModelDeps.estimateScan!(dir, 5);
    const withRepo = defaultThreatModelDeps.estimateScan!(dir, 5, { repoMatchers: true });
    expect(withRepo).not.toEqual(plain);
  });

  it("--matchers adds the operator's file to the estimate", () => {
    const file = join(temp(), "ops.json");
    writeFileSync(file, MATCHERS);
    const dir = repo();
    expect(defaultThreatModelDeps.estimateScan!(dir, 5, { matchers: file })).not.toEqual(defaultThreatModelDeps.estimateScan!(dir, 5));
  });

  it("passes the flags to the estimate and warns for --repo-matchers", async () => {
    const estimateScan = vi.fn(() => ({ lowUsd: 0.1, highUsd: 0.2 }));
    const { d, err } = deps({ estimateScan, runScan: async () => ({ note: "stop" }), openTerminal: () => ({ say: () => {}, ask: async () => "n", close: () => {} }) });
    await runThreatModel(repo(), options({ repoMatchers: true }), d).catch(() => undefined);
    expect(err.join("\n")).toMatch(/--repo-matchers reads \.0\/matchers\.yaml/);
    expect(estimateScan).toHaveBeenCalledWith(expect.any(String), expect.any(Number), { repoMatchers: true });
  });

  it("a bad matcher file is a usage error before any model call", async () => {
    const bad = join(temp(), "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 1, lineMatchers: [{ kind: "exec", linePattern: ".*", examples: { match: ["a"], noMatch: ["b"] } }] }));
    const { d, open } = deps();
    await expect(runThreatModel(repo(), options({ matchers: bad }), d)).rejects.toThrow(/matchers file .*Unsafe regular expression/);
    expect(open).not.toHaveBeenCalled();
  });

  it("the flags need --scan", async () => {
    const { d, open } = deps();
    await expect(runThreatModel(repo(), options({ scan: false, repoMatchers: true }), d)).rejects.toThrow(/apply to --scan/);
    expect(open).not.toHaveBeenCalled();
  });
});
