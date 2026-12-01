import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportReport } from "@0/engine";
import { stringifySuppressions, type CommittedSuppression, type Finding, type ScanReport } from "@0/engine/shared";
import { loadSuppressions } from "./committed-suppressions-load.js";
import { appendSuppression, buildSuppression } from "./commands/findings-suppress-write.js";
import { scanExitCode, scanJson, toScanReport, type ScanOutcome } from "./scan-report.js";

const entry: CommittedSuppression = { path: "src/users.ts", line: 12, category: "sql-injection", reason: "Input is an enum upstream", approver: "dana", created: "2026-11-25", expires: "2027-02-01" };
const finding = (over: Partial<Finding> = {}): Finding => ({ id: "f1", templateId: "manual", title: "SQL injection in /users", description: "", severity: "high", category: "sql-injection", status: "discovered", timestamp: 1, fingerprint: "abc", confidence: 0.9, evidence: { request: "", response: "", analysis: "id reaches the query" }, reviewAnnotation: { path: "src/users.ts", startLine: 12 }, ...over }) as Finding;
const outcome = (suppressions?: { entries: CommittedSuppression[]; source: string }, completedAt = "2026-12-05T00:00:00.000Z"): ScanOutcome => ({ target: "repo", threadId: "t", startedAt: "2026-12-05T00:00:00.000Z", completedAt, budgetUsd: 5, costUsd: 0, budgetExhausted: false, failed: false, summary: "", ...(suppressions ? { suppressions } : {}) });
const dir = () => mkdtempSync(join(tmpdir(), "suppr-"));

describe("scan with committed suppressions", () => {
  const declared = { entries: [entry], source: "base/.0security/suppressions.yaml" };
  it("--fail-on ignores an active suppression and still fails without it", () => {
    expect(scanExitCode(outcome(), [finding()], "high")).toBe(1);
    expect(scanExitCode(outcome(declared), [finding()], "high")).toBe(0);
  });
  it("an expired entry stops suppressing", () => {
    expect(scanExitCode(outcome(declared, "2027-02-05T00:00:00.000Z"), [finding()], "high")).toBe(1);
  });
  it("does not suppress another finding", () => {
    expect(scanExitCode(outcome(declared), [finding({ reviewAnnotation: { path: "src/other.ts", startLine: 12 } })], "high")).toBe(1);
  });
  it("keeps the finding in the JSON, counted apart, with the reason", () => {
    const json = scanJson(outcome(declared), [finding()]) as Record<string, any>;
    expect(json.counts.total).toBe(0);
    expect(json.findings).toHaveLength(1);
    expect(json.findings[0].triage.reason).toContain("Input is an enum upstream");
  });
  it("writes a SARIF suppression with the reason, approver and expiry", async () => {
    const report = await toScanReport(outcome(declared), { target: "", scanDepth: "default", startedAt: "", completedAt: "", durationMs: 0, summary: { totalAttacks: 0, totalFindings: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }, findings: [finding()] } as unknown as ScanReport);
    const sarif = JSON.parse(new TextDecoder().decode((await exportReport(report, "sarif")).body)) as { runs: Array<{ results: Array<{ suppressions?: Array<{ justification?: string; properties?: Record<string, string> }> }> }> };
    const suppression = sarif.runs[0]!.results[0]!.suppressions![0]!;
    expect(suppression.justification).toContain("Input is an enum upstream");
    expect(suppression.properties).toMatchObject({ approver: "dana" });
    expect(suppression.properties!.expiresAt).toBe("2027-02-01T23:59:59.999Z");
  });
});

describe("loadSuppressions", () => {
  it("reads nothing unless a file or ref is named", () => { expect(loadSuppressions(dir(), {}, () => {})).toBeUndefined(); });
  it("loads a file, reports expired entries, and refuses an invalid file", () => {
    const d = dir();
    const file = join(d, "s.yaml");
    writeFileSync(file, stringifySuppressions([entry]));
    const warnings: string[] = [];
    expect(loadSuppressions(d, { suppressions: file }, text => warnings.push(text), Date.parse("2027-03-01"))?.entries).toHaveLength(1);
    expect(warnings[0]).toContain("expired 2027-02-01");
    writeFileSync(file, "version: 1\nsuppressions:\n  - path: a.ts\n");
    expect(() => loadSuppressions(d, { suppressions: file }, () => {})).toThrow("Nothing was suppressed");
  });
  it("reads from the base ref, not the working tree", () => {
    const d = dir();
    const git = (...args: string[]) => execFileSync("git", ["-C", d, "-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    expect(loadSuppressions(d, { suppressionsRef: "main" }, () => {})).toBeUndefined();
    mkdirSync(join(d, ".0security"));
    writeFileSync(join(d, ".0security/suppressions.yaml"), stringifySuppressions([entry]));
    git("add", "."); git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "pr");
    writeFileSync(join(d, ".0security/suppressions.yaml"), stringifySuppressions([entry, { ...entry, path: "src/own.ts", reason: "pr adds its own" }]));
    git("commit", "-aq", "-m", "pr");
    expect(loadSuppressions(d, { suppressionsRef: "main" }, () => {}, Date.parse("2026-12-05"))?.entries).toHaveLength(1);
  });
  it("refuses a ref that could be an option", () => {
    expect(() => loadSuppressions(dir(), { suppressionsRef: "--output=x" }, () => {})).toThrow("--suppressions-ref");
    expect(() => loadSuppressions(dir(), { suppressionsRef: "a", suppressions: "b" }, () => {})).toThrow("not both");
  });
});

describe("findings suppress --write", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const row = { category: "sql-injection", reviewAnnotation: JSON.stringify({ path: "src/users.ts", startLine: 12 }) };
  const flags = { reason: "enum upstream", approver: "dana", expires: "30d" };
  it("builds a valid entry and appends to the file", () => {
    const built = buildSuppression(row, flags, now);
    expect(built).toMatchObject({ path: "src/users.ts", line: 12, created: "2026-12-01", expires: "2026-12-31" });
    const file = join(dir(), "nested", "s.yaml");
    appendSuppression(file, built);
    appendSuppression(file, built);
    expect(readFileSync(file, "utf8").match(/path:/g)).toHaveLength(2);
  });
  it("refuses to write through a symbolic link", () => {
    const d = dir();
    writeFileSync(join(d, "real.yaml"), "");
    symlinkSync(join(d, "real.yaml"), join(d, "link.yaml"));
    expect(() => appendSuppression(join(d, "link.yaml"), buildSuppression(row, flags, now))).toThrow("symbolic link");
  });
  it("refuses a missing reason, approver or expiry and an over-long expiry", () => {
    expect(() => buildSuppression(row, { ...flags, reason: "" }, now)).toThrow("reason");
    expect(() => buildSuppression(row, { ...flags, approver: undefined as unknown as string }, now)).toThrow("approver");
    expect(() => buildSuppression(row, { reason: "x", approver: "d" }, now)).toThrow("expiry");
    expect(() => buildSuppression(row, { ...flags, expires: "120d" }, now)).toThrow("90");
  });
});
