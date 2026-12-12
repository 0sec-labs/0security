import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildInventory } from "@0/engine";
import { coverageFacts, coverageGateFailure, coverageVerdict, parseMinCoverage } from "../../scan-coverage-gate.js";
import { planScan, planText } from "../../scan-plan.js";
import { runScan, type ScanDeps } from "../scan.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "scan-gate-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

/** Three small route files, one file over the size limit. */
function repo(): string {
  const dir = temp();
  mkdirSync(join(dir, "src"));
  for (const name of ["a", "b", "c"]) writeFileSync(join(dir, "src", `${name}.js`), `app.get("/${name}", (req, res) => res.send("ok"));\n`);
  writeFileSync(join(dir, "src", "big.js"), `// ${"x".repeat(600 * 1024)}\n`);
  return dir;
}

describe("coverage facts", () => {
  it("counts files skipped as too large and the entry-point kinds with no units", () => {
    const facts = coverageFacts(buildInventory(repo(), {}));
    expect(facts).toMatchObject({ sourceFiles: 4, coveredFiles: 3, coveragePercent: 75, skipped: { tooLarge: 1, unitLimit: 0, unreadable: 0, walkLimit: false } });
    expect(facts.emptyKinds).toContain("cron");
    expect(facts.emptyKinds).not.toContain("http-route");
  });
  it("names the changed files a diff-scoped scan could not review", () => {
    const dir = repo();
    writeFileSync(join(dir, "settings.yaml"), "retentionDays: 30\n");
    const facts = coverageFacts(buildInventory(dir, { only: new Set(["settings.yaml", "src/a.js"]) }));
    expect(facts.changedNotReviewed).toEqual(["settings.yaml: changed but not reviewed: unsupported type"]);
    expect(coverageFacts(buildInventory(dir, {})).changedNotReviewed).toBeUndefined();
  });
  it("counts files past the unit limit and the walk limit", () => {
    const dir = repo();
    const limited = coverageFacts(buildInventory(dir, { maxEntryUnits: 1 }));
    expect(limited.skipped.unitLimit).toBe(2);
    expect(limited.coveragePercent).toBe(25);
    expect(coverageFacts(buildInventory(dir, { maxFiles: 2 })).skipped.walkLimit).toBe(true);
  });
  it("an empty folder is fully covered", () => {
    expect(coverageFacts(buildInventory(temp(), {})).coveragePercent).toBe(100);
  });
});

describe("--min-coverage", () => {
  it("is off by default and accepts 0 to 100 only", () => {
    expect(parseMinCoverage(undefined)).toBeUndefined();
    expect(parseMinCoverage("80")).toBe(80);
    expect(parseMinCoverage("99.5")).toBe(99.5);
    for (const bad of ["-1", "101", "abc", "", "5%"]) expect(() => parseMinCoverage(bad)).toThrow(/0 to 100/);
  });
  it("refuses below the minimum with a suggestion, passes at it", () => {
    const facts = coverageFacts(buildInventory(repo(), {}));
    expect(coverageGateFailure(facts, undefined)).toBeUndefined();
    expect(coverageGateFailure(facts, 75)).toBeUndefined();
    expect(coverageGateFailure(facts, 80)).toMatch(/75% is below --min-coverage 80%.*--scope/);
    expect(coverageVerdict(facts, 80)).toContain("refused");
    expect(coverageVerdict(facts, 50)).toContain("would pass");
  });
  it("shows the facts and the verdict in the plan, text and JSON", () => {
    const inventory = buildInventory(repo(), {});
    const plan = planScan(inventory, { folder: "x", batchSize: 25, batchesMode: "auto", budgetUsd: 5, minCoverage: 90 });
    expect(plan.coverage).toMatchObject({ coveragePercent: 75, minCoverage: 90, gate: "refuse" });
    const text = planText(plan);
    expect(text).toContain("Coverage: 75%");
    expect(text).toContain("1 too large");
    expect(text).toContain("Gate: a scan would be refused");
    expect(planText(planScan(inventory, { folder: "x", batchSize: 25, batchesMode: "auto", budgetUsd: 5 }))).not.toContain("Gate:");
  });
});

function fakes() {
  const err: string[] = [];
  const open = vi.fn(async () => ({ request: vi.fn(), dispose: vi.fn() }) as never);
  const startConsole = vi.fn(async () => () => {});
  const deps = { open, out: () => {}, err: (text: string) => err.push(text), sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"), writeBytes: vi.fn(), startConsole, changedFiles: vi.fn(async () => undefined), prePass: vi.fn(async () => undefined), diffFiles: vi.fn(async () => []) } as unknown as ScanDeps;
  return { deps, err, open, startConsole };
}
const options = (extra: Record<string, unknown> = {}) => ({ budget: "5", format: "json", timeout: "60", skill: "scan", passes: "1", batches: "off", ...extra }) as never;

describe("scan gate before any model call", () => {
  it("exits 1 and starts nothing when coverage is below --min-coverage", async () => {
    const { deps, err, open, startConsole } = fakes();
    await runScan(repo(), options({ minCoverage: "90" }), deps);
    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/Coverage: 75%/);
    expect(err.join("\n")).toMatch(/below --min-coverage 90%.*nothing was spent/);
    expect(open).not.toHaveBeenCalled();
    expect(startConsole).not.toHaveBeenCalled();
  });
  it("prints no coverage line without --min-coverage", async () => {
    const { deps, err } = fakes();
    deps.open = vi.fn(async () => { throw new Error("stop before the model"); });
    await runScan(repo(), options(), deps).catch(() => {});
    expect(err.join("\n")).not.toMatch(/^Coverage:/m);
  });
  it("rejects a bad value as a usage error", async () => {
    const { deps, open } = fakes();
    await runScan(repo(), options({ minCoverage: "150" }), deps);
    expect(process.exitCode).toBe(2);
    expect(open).not.toHaveBeenCalled();
  });
  it("--plan prints the facts and the verdict and exits 0", async () => {
    const out: string[] = [];
    const { deps } = fakes();
    deps.out = bytes => { out.push(String(bytes)); };
    await runScan(repo(), options({ plan: true, format: "md", minCoverage: "90" }), deps);
    expect(out.join("")).toContain("Gate: a scan would be refused");
    expect(process.exitCode ?? 0).toBe(0);
  });
});
