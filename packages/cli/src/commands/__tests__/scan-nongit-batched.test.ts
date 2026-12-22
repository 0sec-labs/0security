import { CoverageLedger } from "@0/engine/storage";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as review from "../../scan-review.js";
import { runScan, type ScanDeps, type ScanOptions } from "../scan.js";

const dirs: string[] = [];
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "nongit-batched-")); dirs.push(dir); return dir; };
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

/** A plain folder large enough to force several batches, with no `.git`. */
function plainApp(entryPoints: number): string {
  const dir = folder();
  for (let index = 0; index < entryPoints; index++) {
    mkdirSync(join(dir, `mod${index}`));
    writeFileSync(join(dir, `mod${index}`, "route.ts"), `export function handle${index}(req: { q: string }) { return eval(req.q); }\n`);
  }
  return dir;
}

function deps(): { deps: ScanDeps; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out, err,
    deps: {
      runPiSourceScan: vi.fn<NonNullable<ScanDeps["runPiSourceScan"]>>(async ({ source, beforeDispatch }) => {
        expect(source.head).toBeUndefined();
        expect(source.worktreeDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(beforeDispatch?.(0.02)).toBe(true);
        return { findings: [], reviewed: source.files.map(file => file.path), costUsd: 0.01 };
      }),
      open: vi.fn(async () => { throw new Error("console should not open for pinned directory batches"); }),
      out: bytes => out.push(String(bytes)),
      err: text => err.push(text),
      sleep: async () => {},
      now: () => new Date("2026-01-01T00:00:00Z"),
      writeBytes: vi.fn(),
      loadReport: vi.fn(async () => ({
        target: "", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0,
        summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        findings: [], warnings: [],
      }) as never),
      startConsole: vi.fn(async () => () => {}),
      changedFiles: vi.fn(async () => undefined),
      prePass: vi.fn(async () => undefined),
      diffFiles: vi.fn(async () => []),
      clone: vi.fn(async () => ({ dir: "/tmp/cloned", dispose: vi.fn() })),
      openLedger: path => new CoverageLedger(path),
      gitHead: async () => undefined,
    },
  };
}

const options = (dbPath: string): ScanOptions => ({
  budget: "5", format: "json", timeout: "60", skill: "scan", passes: "1",
  batches: "on", batchSize: "3", retries: "0", prepass: "off", dbPath, coverageRounds: "0",
}) as ScanOptions;

describe("batched scans of a non-git folder", () => {
  it("reviews every batch from a directory snapshot without opening the console", async () => {
    const dir = plainApp(12);
    const { deps: scanDeps, out, err } = deps();
    await runScan(dir, options(join(folder(), "scans.db")), scanDeps);
    expect(out[0], err.join("\n")).toBeDefined();
    const report = JSON.parse(out[0]!);
    expect(report).toMatchObject({
      status: "complete",
      coverage: {
        batches: { reviewed: expect.any(Number), total: expect.any(Number) },
        pinnedWorktree: { digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      },
    });
    expect(report.coverage.pinnedWorktree).not.toHaveProperty("head");
    expect(report.coverage.batches.reviewed).toBe(report.coverage.batches.total);
    expect(report.coverage.batches.total).toBeGreaterThan(1);
    expect(vi.mocked(scanDeps.runPiSourceScan!).mock.calls.length).toBe(report.coverage.batches.total);
    expect(scanDeps.open).not.toHaveBeenCalled();
    expect(err.join("\n")).not.toMatch(/ineligible for bounded/);
  });

  it("still reviews when reviewScopeFiles omits paths the snapshot captured", async () => {
    // reviewScopeFiles can drop paths (size/text filters). Pinned worktree batches must not use that
    // list as the only eligibility gate: they cannot fall back to the console, so a mismatch used to
    // fail every batch before inference.
    const dir = plainApp(12);
    vi.spyOn(review, "reviewScopeFiles").mockReturnValue([]);
    const { deps: scanDeps, out, err } = deps();
    await runScan(dir, options(join(folder(), "scans.db")), scanDeps);
    expect(err.join("\n")).not.toMatch(/ineligible for bounded/);
    expect(out[0], err.join("\n")).toBeDefined();
    const report = JSON.parse(out[0]!);
    expect(report.status).toBe("complete");
    expect(report.coverage.batches.reviewed).toBe(report.coverage.batches.total);
    expect(vi.mocked(scanDeps.runPiSourceScan!).mock.calls.length).toBeGreaterThan(1);
  });

  it("uses real git helpers against a plain folder outside any work tree", async () => {
    const dir = plainApp(12);
    const { defaultScanDeps } = await import("../scan.js");
    const { deps: scanDeps, out, err } = deps();
    const merged: ScanDeps = {
      ...defaultScanDeps,
      ...scanDeps,
      changedFiles: defaultScanDeps.changedFiles,
      gitHead: defaultScanDeps.gitHead,
    };
    await runScan(dir, options(join(folder(), "scans.db")), merged);
    expect(out[0], err.join("\n")).toBeDefined();
    expect(JSON.parse(out[0]!).status).toBe("complete");
    expect(vi.mocked(scanDeps.runPiSourceScan!).mock.calls.length).toBeGreaterThan(1);
  });

  it("reviews a batch again as two halves when its reply stops at the output cap, and gives it the files it imports", async () => {
    const dir = plainApp(6);
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib", "guard.ts"), "export function guard(req: unknown) { return true; }\n");
    writeFileSync(join(dir, "mod0", "route.ts"), 'import { guard } from "../lib/guard";\nexport function handle0(req: { q: string }) { guard(req); return eval(req.q); }\n');
    const { deps: scanDeps, out, err } = deps();
    let capped = false;
    const calls: Array<{ files: string[]; related: string[] }> = [];
    scanDeps.runPiSourceScan = vi.fn<NonNullable<ScanDeps["runPiSourceScan"]>>(async ({ source, related, beforeDispatch }) => {
      calls.push({ files: source.files.map(file => file.path), related: (related ?? []).map(file => file.path) });
      expect(beforeDispatch?.(0.001)).toBe(true);
      if (!capped && source.files.length > 1) {
        capped = true;
        return { findings: [], reviewed: [], costUsd: 0.002, tokens: 10, outputCapped: true, error: "Committed-source review did not complete before its output limit." };
      }
      return { findings: [], reviewed: source.files.map(file => file.path), costUsd: 0.001, tokens: 5 };
    });
    await runScan(dir, { ...options(join(folder(), "scans.db")), batchSize: "6" } as ScanOptions, scanDeps);
    expect(out[0], err.join("\n")).toBeDefined();
    const report = JSON.parse(out[0]!);
    expect(report.status).toBe("complete");
    expect(report.coverage.batches.reviewed).toBe(report.coverage.batches.total);
    const [first, half1, half2] = calls;
    expect(half1!.files.length + half2!.files.length).toBe(first!.files.length);
    expect(new Set([...half1!.files, ...half2!.files])).toEqual(new Set(first!.files));
    expect(calls.find(call => call.files.includes("mod0/route.ts"))?.related).toContain("lib/guard.ts");
  });
});
