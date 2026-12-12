import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canReviewDeletedPrPaths, includeDeletedPrFiles, pinPrDiff } from "./scan-pinned-pr-diff.js";
import { pinScanSource, pinWorktreeSource, worktreeSnapshotMatches } from "./scan-pinned-source.js";

const folders: string[] = [];
function repo() {
  const folder = mkdtempSync(join(tmpdir(), "0-pinned-review-"));
  folders.push(folder);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init");
  const write = (path: string, text: string) => writeFileSync(join(folder, path), text);
  const commit = () => { git("add", "."); git("commit", "--quiet", "-m", "fixture"); return git("rev-parse", "HEAD"); };
  return { folder, write, commit, git };
}
afterEach(() => { while (folders.length) rmSync(folders.pop()!, { recursive: true, force: true }); });

it.each(["Pod", "Secret"])("classifies a deleted Kubernetes %s using pinned base bytes", async kind => {
  const { folder, write, commit, git } = repo();
  const path = "workload.yaml";
  const content = `apiVersion: v1\nkind: ${kind}\nmetadata: { name: fixture }\n`;
  write(path, content);
  const base = commit();
  git("rm", path);
  const head = commit();
  const source = { head, base, files: [] };
  const selected = await includeDeletedPrFiles(folder, base, source);
  expect(await canReviewDeletedPrPaths(folder, base, [path])).toBe(kind === "Pod");
  if (kind === "Secret") {
    expect(selected).toEqual(source);
  } else {
    expect(selected.files).toEqual([{ path, content, baseRevision: base }]);
    expect(await pinPrDiff(folder, selected)).toMatchObject({ base, head, files: [{ path, addedLines: [], baseLines: [[1, 3]] }] });
  }
});

it("captures eligible base-side files in an opted-in partial deletion review", async () => {
  const { folder, write, commit, git } = repo();
  const content = "export const retentionDays = 14;\n";
  write("policy.ts", content);
  write("secret.yaml", "apiVersion: v1\nkind: Secret\nmetadata: { name: fixture }\n");
  write("release.unreviewed", "Release notes.\n");
  const base = commit();
  git("rm", "policy.ts", "secret.yaml", "release.unreviewed");
  const head = commit();
  const source = { head, base, files: [] };
  expect(await includeDeletedPrFiles(folder, base, source)).toEqual(source);
  expect(await includeDeletedPrFiles(folder, base, source, false, {
    selection: ["policy.ts", "secret.yaml"], allowPartial: true,
  })).toEqual(source);
  const captured = await includeDeletedPrFiles(folder, base, source, false, { allowPartial: true });
  expect(captured.files).toEqual([{ path: "policy.ts", content, baseRevision: base }]);
  expect(await pinPrDiff(folder, captured, { allowSubset: true })).toMatchObject({
    base, head, omittedPaths: ["release.unreviewed", "secret.yaml"],
    files: [{ path: "policy.ts", baseLines: [[1, 1]] }],
  });
});

describe("pinScanSource", () => {
  it("pins exact head and base and reads only requested committed paths", async () => {
    const { folder, write, commit } = repo();
    write("a file.ts", "export const value = 'before';\n");
    write("untouched.ts", "export const retained = true;\n");
    const base = commit();
    const content = "export const value = 'after';\n";
    write("a file.ts", content);
    const head = commit();
    expect(await pinScanSource(folder, ["a file.ts"], base)).toEqual({ head, base, files: [{ path: "a file.ts", content }] });
    expect(await pinScanSource(folder, ["untouched.ts"], base)).toBeUndefined();
    write("a file.ts", "working tree differs");
    expect(await pinScanSource(folder, ["a file.ts"], base)).toBeUndefined();
  });

  it("ignores only exact unstaged or untracked output paths", async () => {
    const { folder, write, commit, git } = repo();
    write("app.ts", "export const enabled = true;");
    write("generated.md", "Initial");
    const head = commit();
    write("generated.md", "Generated");
    const opts = { ignoredWorktreePaths: ["generated.md"] };
    expect((await pinScanSource(folder, ["app.ts"], undefined, opts))?.head).toBe(head);
    expect(await pinScanSource(folder, ["generated.md"], undefined, opts)).toBeUndefined();
    git("add", "generated.md");
    expect(await pinScanSource(folder, ["app.ts"], undefined, opts)).toBeUndefined();
  });

  it.each(["staged", "unstaged", "untracked"])("admits a clean explicit selection beside unrelated %s changes", async mode => {
    const { folder, write, commit, git } = repo();
    const content = "export const retentionDays = 30;";
    write("retention.ts", content);
    write("storage.ts", "export const storageDays = 30;");
    const head = commit();
    write(mode === "untracked" ? "draft.ts" : "storage.ts", "export const storageDays = 45;");
    if (mode === "staged") git("add", "storage.ts");
    const opts = { allowUnrelatedChanges: true };
    expect(await pinScanSource(folder, ["retention.ts"], undefined, opts))
      .toEqual({ head, files: [{ path: "retention.ts", content }] });
    expect(await pinScanSource(folder, ["retention.ts"])).toBeUndefined();
    write("retention.ts", "export const retentionDays = 60;");
    expect(await pinScanSource(folder, ["retention.ts"], undefined, opts)).toBeUndefined();
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("rejects a selected file hidden from Git status by %s", async flag => {
    const { folder, write, commit, git } = repo();
    write("app.ts", "export const enabled = true;");
    commit();
    git("update-index", flag, "app.ts");
    write("app.ts", "export const enabled = false;");
    expect(git("status", "--porcelain")).toBe("");
    expect(await pinScanSource(folder, ["app.ts"])).toBeUndefined();
  });

  it("rejects symlinks, oversized source, and paths outside the declared root", async () => {
    const { folder, write, commit } = repo();
    write("large.ts", "x".repeat(200 * 1024 + 1));
    symlinkSync("large.ts", join(folder, "link.ts"));
    commit();
    expect(await pinScanSource(folder, ["link.ts"])).toBeUndefined();
    expect(await pinScanSource(folder, ["large.ts"])).toBeUndefined();
    expect(await pinScanSource(folder, ["../large.ts"])).toBeUndefined();
  });
});

it("captures modified and untracked source with a stable digest and rejects symlinks", async () => {
  const { folder, write, commit, git } = repo();
  write("retention.ts", "export const days = 30;");
  const head = commit();
  const edited = "export const days = 45;";
  write("retention.ts", edited);
  write("draft.ts", "export const draft = true;");
  symlinkSync("retention.ts", join(folder, "link.ts"));
  const status = git("status", "--porcelain");
  const snapshot = await pinWorktreeSource(folder, ["retention.ts", "draft.ts"]);
  expect(snapshot).toMatchObject({ head, worktreeDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    files: [{ path: "draft.ts", content: "export const draft = true;" }, { path: "retention.ts", content: edited }] });
  expect(await pinWorktreeSource(folder, ["draft.ts", "retention.ts"])).toEqual(snapshot);
  expect(await pinWorktreeSource(folder, ["link.ts"])).toBeUndefined();
  expect(git("status", "--porcelain")).toBe(status);
  write("retention.ts", "export const days = 60;");
  expect((await pinWorktreeSource(folder, ["retention.ts", "draft.ts"]))?.worktreeDigest).not.toBe(snapshot?.worktreeDigest);
});

it("captures inventory-sized worktrees while preserving the existing resume digest", async () => {
  const { folder, write, commit } = repo();
  write("base.ts", "export const base = true;");
  const head = commit();
  const content = `export const message = "${"a".repeat(8200)}";\n`;
  const paths = Array.from({ length: 520 }, (_, index) => `draft-${String(index).padStart(3, "0")}.ts`);
  for (const path of paths) write(path, content);
  const snapshot = await pinWorktreeSource(folder, paths, "batch");
  const files = paths.map(path => ({ path, content }));
  const worktreeDigest = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  expect(snapshot).toMatchObject({ head, worktreeDigest });
  expect(snapshot?.files).toEqual(files);
  expect(await worktreeSnapshotMatches(folder, snapshot!)).toBe(true);
  write(paths[0]!, "export const changed = true;");
  expect(await worktreeSnapshotMatches(folder, snapshot!)).toBe(false);
});

it("admits an oversized reviewable file alone without increasing the multi-file cap", async () => {
  const { folder, write, commit } = repo();
  const content = `export const value = "${"x".repeat(90 * 1024)}";\n`;
  write("large.ts", content);
  write("small.ts", "export const small = true;");
  const head = commit();
  expect(await pinScanSource(folder, ["large.ts"])).toEqual({ head, files: [{ path: "large.ts", content }] });
  expect(await pinScanSource(folder, ["large.ts", "small.ts"])).toBeUndefined();
  write("large.ts", content + "// edited");
  expect((await pinWorktreeSource(folder, ["large.ts"]))?.files[0]?.content).toBe(content + "// edited");
  expect(await pinWorktreeSource(folder, ["large.ts", "small.ts"])).toBeUndefined();
  expect((await pinWorktreeSource(folder, ["large.ts", "small.ts"], "batch"))?.files).toHaveLength(2);
});
