import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return { ...actual, Worker: class { constructor() { throw new Error("Worker is not available in this build"); } } };
});

const { runScan } = await import("../scan.js");
type ScanDeps = import("../scan.js").ScanDeps;

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-no-worker-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

const MATCHERS = JSON.stringify({ version: 1, lineMatchers: [{ kind: "cron", exts: ["ts"], linePattern: "\\bticker\\(", examples: { match: ["ticker(1)"], noMatch: ["tick(1)"] } }] });

function fakes() {
  const out: string[] = [];
  const err: string[] = [];
  const open = vi.fn(async () => ({ request: vi.fn(), dispose: vi.fn() }) as never);
  const deps = { open, out: (text: string) => { out.push(String(text)); }, err: (text: string) => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"), writeBytes: vi.fn(), startConsole: vi.fn(async () => () => {}), changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []) } as unknown as ScanDeps;
  return { deps, out, err, open };
}
const options = (extra: Record<string, unknown> = {}) => ({ budget: "5", format: "json", timeout: "60", skill: "scan", passes: "1", batches: "off", plan: true, ...extra }) as never;
const repo = () => {
  const dir = temp();
  mkdirSync(join(dir, ".0"));
  writeFileSync(join(dir, ".0/matchers.json"), MATCHERS);
  writeFileSync(join(dir, "app.ts"), "ticker(5);\napp.get('/a', h);\n");
  return dir;
};

describe("--matchers and --repo-matchers in a build that cannot start the isolated worker", () => {
  it("are a usage error that says why and what to do, before any model call", async () => {
    for (const extra of [{ repoMatchers: true }, { matchers: join(repo(), ".0/matchers.json") }]) {
      const { deps, err, open } = fakes();
      await runScan(repo(), options({ ...extra, plan: false }), deps);
      expect(process.exitCode).toBe(2);
      expect(err.join("\n")).toMatch(/added matchers run in an isolated worker and this build cannot start one \(Worker is not available in this build\); use the npm\/native build or omit --matchers\/--repo-matchers/);
      expect(open).not.toHaveBeenCalled();
      process.exitCode = undefined;
    }
  });

  it("do not affect a scan that did not ask for them", async () => {
    const { deps, out, err } = fakes();
    await runScan(repo(), options(), deps);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(out.join("")).byKind).toEqual({ "http-route": 1 });
    expect(err.join("\n")).not.toMatch(/isolated worker/);
  });
});
