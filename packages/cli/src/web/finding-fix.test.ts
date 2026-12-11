import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BurndownState, StateStore } from "../commands/burndown.js";
import { findingFixInfo as readFixInfo, locationOf, readFixDiff, MAX_DIFF_BYTES } from "./finding-fix.js";

const findingFixInfo = (...[fingerprint, findingId, scope, state, readChecks]: Parameters<typeof readFixInfo>) =>
  readFixInfo(fingerprint, findingId, scope, state, readChecks ?? (async () => ({ status: "unavailable", checkedAt: "2026-11-25T00:00:00Z" })));
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-finding-fix-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
function repoWithFix(content = "fixed\n"): void {
  run("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "broken\n"); run("add", "."); run("commit", "-q", "-m", "base");
  run("checkout", "-q", "-b", "0/fix-abc");
  writeFileSync(join(dir, "a.txt"), content); run("commit", "-q", "-am", "fix");
  run("checkout", "-q", "main");
}
const store = (findings: BurndownState["findings"]): StateStore => ({ load: () => ({ version: 1, findings, runs: [] }), save: () => undefined });
const key = (repo: string, fp: string) => `${repo}\u0000${fp}`;

describe("locationOf", () => {
  it("reads the stored annotation of the newest row that has one", () => {
    expect(locationOf([{}, { reviewAnnotation: JSON.stringify({ path: "src/a.ts", startLine: 4, endLine: 6, suggestion: "x" }) }])).toEqual({ path: "src/a.ts", startLine: 4, endLine: 6, suggestion: "x" });
  });
  it("is null without a usable path and line", () => {
    expect(locationOf([{ reviewAnnotation: JSON.stringify({ path: "a.ts" }) }, { reviewAnnotation: JSON.stringify({ path: "", startLine: 1 }) }, { reviewAnnotation: "not json" }])).toBeNull();
  });
  it("drops an end line before the start line", () => {
    expect(locationOf([{ reviewAnnotation: JSON.stringify({ path: "a.ts", startLine: 9, endLine: 2 }) }])).toEqual({ path: "a.ts", startLine: 9 });
  });
});

describe("readFixDiff", () => {
  it("returns the fix commit as a diff from the local branch", async () => {
    repoWithFix();
    const out = await readFixDiff(dir, "0/fix-abc");
    expect(out?.truncated).toBe(false);
    expect(out?.diff).toContain("-broken");
    expect(out?.diff).toContain("+fixed");
  });
  it("shows the recorded fix after the local branch has moved", async () => {
    repoWithFix();
    const commit = run("rev-parse", "0/fix-abc").trim();
    run("branch", "-f", "0/fix-abc", "main");
    expect((await readFixDiff(dir, "0/fix-abc", commit))?.diff).toContain("+fixed");
    expect(await readFixDiff(dir, "0/fix-abc", "main")).toBeNull();
  });
  it("bounds a large diff", async () => {
    repoWithFix("x\n".repeat(MAX_DIFF_BYTES));
    const out = await readFixDiff(dir, "0/fix-abc");
    expect(out?.truncated).toBe(true);
    expect(out!.diff.length).toBeLessThanOrEqual(MAX_DIFF_BYTES);
  });
  it("refuses a missing branch, an option-shaped branch and a relative repository", async () => {
    repoWithFix();
    expect(await readFixDiff(dir, "0/fix-missing")).toBeNull();
    expect(await readFixDiff(dir, "--output=/tmp/x")).toBeNull();
    expect(await readFixDiff(dir, "a..b")).toBeNull();
    expect(await readFixDiff("relative/repo", "0/fix-abc")).toBeNull();
  });
  it("shows no diff when the branch holds more than one commit", async () => {
    repoWithFix();
    run("checkout", "-q", "0/fix-abc"); writeFileSync(join(dir, "a.txt"), "again\n"); run("commit", "-q", "-am", "more"); run("checkout", "-q", "main");
    expect(await readFixDiff(dir, "0/fix-abc")).not.toBeNull();
    run("checkout", "-q", "-b", "0/fix-two", "main"); run("merge", "-q", "--no-ff", "-m", "merge", "0/fix-abc");
    expect(await readFixDiff(dir, "0/fix-two")).toBeNull();
  });
});

describe("findingFixInfo", () => {
  const record = { finding: "f-aaaaaaaaaaaa", branch: "0/fix-abc", result: "pr-opened" as const, pullRequestUrl: "https://github.com/o/r/pull/1", draft: true, checksPassing: false, runId: "r", updatedAt: "2026-03-01T10:00:00.000Z" };
  it("returns the recorded fix for the fingerprint with the exact command, and no repository path", async () => {
    repoWithFix();
    const info = await findingFixInfo("fp-a", "f-aaaaaaaaaaaa-rest", undefined, store({ [key(dir, "fp-a")]: record, [key(dir, "fp-b")]: { ...record, finding: "other" } }));
    expect(info.command).toBe("0security findings fix f-aaaaaa");
    expect(info.records).toHaveLength(1);
    expect(info.records[0]).toMatchObject({ branch: "0/fix-abc", pullRequestUrl: "https://github.com/o/r/pull/1", draft: true, checksPassing: false });
    expect(info.records[0]!.diff).toContain("+fixed");
    expect(JSON.stringify(info)).not.toContain(dir);
  });
  it("is empty without a record, for a no-change run, and for a corrupt state file", async () => {
    expect((await findingFixInfo("fp-a", "f-1", undefined, store({}))).records).toEqual([]);
    expect((await findingFixInfo("fp-a", "f-1", undefined, store({ [key(dir, "fp-a")]: { ...record, result: "no-change" } }))).records).toEqual([]);
    expect((await findingFixInfo("fp-a", "f-1", undefined, { load: () => { throw new Error("bad"); }, save: () => undefined })).records).toEqual([]);
  });
  it("includes actual host CI without confusing it with local checks", async () => {
    const info = await findingFixInfo("fp-a", "f-1", undefined, store({ [key(dir, "fp-a")]: record }), async (repo, url) => {
      expect(repo).toBe(dir);
      expect(url).toBe(record.pullRequestUrl);
      return { status: "passing", checkedAt: "2026-11-25T00:00:00Z", url: "https://github.com/o/r/pull/1/checks" };
    });
    expect(info.records[0]).toMatchObject({ checksPassing: false, ci: { status: "passing" } });
  });
  it("keeps the recorded fix when host CI cannot be read", async () => {
    const info = await findingFixInfo("fp-a", "f-1", undefined, store({ [key(dir, "fp-a")]: record }), async () => { throw new Error("no credentials"); });
    expect(info.records[0]).toMatchObject({ pullRequestUrl: record.pullRequestUrl, ci: { status: "unavailable" } });
  });
  it("does not ask the host about records outside scope", async () => {
    let calls = 0;
    await findingFixInfo("fp-a", "f-1", () => false, store({ [key(dir, "fp-a")]: record }), async () => { calls++; return { status: "passing", checkedAt: "now" }; });
    expect(calls).toBe(0);
  });
  it("drops a pull request link that is not http or https", async () => {
    const info = await findingFixInfo("fp-a", "f-1", undefined, store({ [key(dir, "fp-a")]: { ...record, pullRequestUrl: "javascript:alert(1)", branch: "bad branch" } }));
    expect(info.records[0]).toMatchObject({ pullRequestUrl: null, branch: null });
    expect(info.records[0]!.diff).toBeUndefined();
  });
  it("hides records of repositories outside a scoped account's scope", async () => {
    const records = store({ [key(dir, "fp-a")]: record });
    expect((await findingFixInfo("fp-a", "f-1", target => target !== dir, records)).records).toEqual([]);
    expect((await findingFixInfo("fp-a", "f-1", target => target === dir, records)).records).toHaveLength(1);
  });
});
