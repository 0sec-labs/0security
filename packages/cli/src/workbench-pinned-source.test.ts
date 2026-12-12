import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { readFolderFile } from "./folder-files.js";
import { captureWorkbenchSource, readWorkbenchPrDiff, readWorkbenchSource, readWorkbenchCommittedText, workbenchDiffPaths, workbenchEmptyPrRevision, workbenchSourceRevision } from "./workbench-pinned-source.js";

vi.mock("@0/engine", async importOriginal => ({
  ...await importOriginal<typeof import("@0/engine")>(),
  isAdmittedSmolvmWorkbench: vi.fn(),
}));
vi.mock("./folder-files.js", async importOriginal => ({
  ...await importOriginal<typeof import("./folder-files.js")>(),
  readFolderFile: vi.fn(),
}));

it("requires admission and matches every snapshot file with its host-supplied hash", () => {
  const head = "a".repeat(40);
  const content = "export const enabled = true;\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const manifest = JSON.stringify({ head, files: [{ path: "app.ts", digest }] });
  const read = vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "app.ts" ? content : manifest);
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(false);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toEqual({ head, files: [{ path: "app.ts", content }] });
  expect(readWorkbenchSource("/workspace", ["extra.ts"])).toBeUndefined();
  expect(readWorkbenchSource("/workspace", ["extra.ts"], undefined, true)).toBeUndefined();
  read.mockImplementation((_folder, path) => path === "app.ts" ? "changed" : manifest);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
});

it("uses only the pinned host diff for the requested ref, including its added-line evidence", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const content = "export const enabled = true;\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const prFiles = [{ path: "app.ts", patch: "@@ -1 +1 @@\n+export const enabled = true;", addedLines: [[1, 1]] }];
  const manifest = JSON.stringify({ head, files: [{ path: "app.ts", digest }], diff: { ref: "HEAD~1", base, prFiles } });
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
  vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "app.ts" ? content : manifest);
  expect(workbenchDiffPaths("/workspace", "HEAD")).toBeUndefined();
  expect(workbenchDiffPaths("/workspace", "HEAD~1")).toEqual(["app.ts"]);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
  const source = readWorkbenchSource("/workspace", ["app.ts"], "HEAD~1");
  expect(source).toEqual({ head, base, files: [{ path: "app.ts", content }] });
  expect(readWorkbenchPrDiff("/workspace", source!, "HEAD~1")).toEqual({ base, head, files: prFiles });
});

it("captures committed files in byte-bounded groups and publishes their verified sizes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "workbench-source-size-"));
  try {
    const a = `export const a = "${"a".repeat(36 * 1024)}";\n`;
    const b = `export const b = "${"b".repeat(36 * 1024)}";\n`;
    const sources = new Map([["a.ts", a], ["b.ts", b]]);
    for (const [path, content] of sources) writeFileSync(join(folder, path), content);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git("init");
    git("add", ".");
    git("commit", "-m", "fixture");
    const manifest = await captureWorkbenchSource(folder);
    expect(manifest?.head).toBe(git("rev-parse", "HEAD"));
    expect(manifest?.files.map(file => [file.path, file.bytes])).toEqual([["a.ts", Buffer.byteLength(a)], ["b.ts", Buffer.byteLength(b)]]);
    vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => sources.get(path) ?? JSON.stringify(manifest));
    expect(workbenchSourceRevision("/workspace")?.sizes).toEqual(new Map([["a.ts", Buffer.byteLength(a)], ["b.ts", Buffer.byteLength(b)]]));
    expect(readWorkbenchSource("/workspace", ["a.ts", "b.ts"])).toBeUndefined();
    expect(readWorkbenchSource("/workspace", ["a.ts"], undefined, true)?.files).toEqual([{ path: "a.ts", content: a }]);
    const paths = ["a.ts", "b.ts"];
    const revision = { head: manifest!.head };
    expect(readWorkbenchCommittedText("/workspace", revision, paths, 128 * 1024)).toEqual(sources);
    expect(() => readWorkbenchCommittedText("/workspace", revision, paths, 64 * 1024)).toThrow(/pinned read limit/);
    expect(() => readWorkbenchCommittedText("/workspace", { head: "f".repeat(40) }, paths, 128 * 1024)).toThrow(/manifest changed/);
    sources.set("a.ts", "changed source");
    expect(() => readWorkbenchCommittedText("/workspace", revision, paths, 128 * 1024)).toThrow(/could not verify/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

it("carries mixed PR hunks across the workbench manifest with only added head lines eligible", async () => {
  const folder = mkdtempSync(join(tmpdir(), "workbench-pr-mixed-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    git("init");
    writeFileSync(join(folder, "app.ts"), "export const removed = true;\nexport const context = true;\n");
    git("add", "app.ts");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const content = "export const context = true;\nexport const enabled = true;\n";
    writeFileSync(join(folder, "app.ts"), content);
    git("commit", "-qam", "change");
    const head = git("rev-parse", "HEAD");
    const manifest = await captureWorkbenchSource(folder, ["--skill", "pr-diff-review", "--diff", base]);
    expect(manifest?.head).toBe(head);
    vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "app.ts" ? content : JSON.stringify(manifest));
    const source = readWorkbenchSource("/workspace", ["app.ts"], base);
    expect(source).toEqual({ head, base, files: [{ path: "app.ts", content }] });
    expect(readWorkbenchPrDiff("/workspace", source!, base)).toMatchObject({
      head, base, files: [{ path: "app.ts", patch: expect.stringContaining("-export const removed = true;"), addedLines: [[2, 2]] }],
    });

    git("rm", "app.ts");
    git("commit", "-qm", "remove source");
    const deletionHead = git("rev-parse", "HEAD");
    const deleted = await captureWorkbenchSource(folder, ["--skill", "pr-diff-review", "--diff", head]);
    expect(deleted).toMatchObject({ head: deletionHead, diff: { ref: head, base: head },
      files: [{ path: "app.ts", deletedSource: content }] });
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => {
      if (path === "app.ts") throw new Error("Deleted source is absent from the guest checkout");
      return JSON.stringify(deleted);
    });
    expect(workbenchDiffPaths("/workspace", head)).toEqual(["app.ts"]);
    expect(workbenchSourceRevision("/workspace", head)?.deletedPaths).toEqual(["app.ts"]);
    expect(workbenchEmptyPrRevision("/workspace", head)).toBeUndefined();
    const deletionSource = readWorkbenchSource("/workspace", ["app.ts"], head);
    expect(deletionSource).toEqual({ head: deletionHead, base: head, files: [{ path: "app.ts", content, baseRevision: head }] });
    expect(readWorkbenchPrDiff("/workspace", deletionSource!, head)).toMatchObject({
      head: deletionHead, base: head, files: [{ path: "app.ts", addedLines: [], baseLines: [[1, 2]] }],
    });
    expect(() => readWorkbenchCommittedText("/workspace", { head: deletionHead, base: head }, ["app.ts"], 1024, head))
      .toThrow(/could not verify/);
    expect(workbenchEmptyPrRevision("/workspace", base)).toBeUndefined();

    vi.mocked(readFolderFile).mockReturnValue(JSON.stringify({
      ...deleted, files: deleted!.files.map(file => ({ ...file, deletedSource: content.replace("true", "null") })),
    }));
    expect(readWorkbenchSource("/workspace", ["app.ts"], head)).toBeUndefined();

    writeFileSync(join(folder, "archive.ts"), content);
    git("add", "archive.ts");
    git("commit", "-qm", "add archive");
    const mixed = await captureWorkbenchSource(folder, ["--skill", "pr-diff-review", "--diff", head]);
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "archive.ts" ? content : JSON.stringify(mixed));
    const mixedSource = readWorkbenchSource("/workspace", ["app.ts", "archive.ts"], head);
    expect(mixedSource?.files).toEqual([{ path: "app.ts", content, baseRevision: head }, { path: "archive.ts", content }]);
    expect(readWorkbenchPrDiff("/workspace", mixedSource!, head)?.files).toMatchObject([
      { path: "app.ts", addedLines: [], baseLines: [[1, 2]] },
      { path: "archive.ts", addedLines: [[1, 2]] },
    ]);

    const metadataBase = git("rev-parse", "HEAD");
    writeFileSync(join(folder, "other.yaml"), "displayName: Fixture\n");
    git("add", "other.yaml");
    git("commit", "-qm", "add unsupported metadata");
    const partialHead = git("rev-parse", "HEAD");
    const prArgs = ["--skill", "pr-diff-review", "--diff"];
    expect(await captureWorkbenchSource(folder, [...prArgs, head])).toBeUndefined();
    const partial = await captureWorkbenchSource(folder, [...prArgs, head, "--allow-partial"]);
    expect(partial).toMatchObject({ head: partialHead, diff: { base: head, omittedPaths: ["other.yaml"] } });
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "archive.ts" ? content : JSON.stringify(partial));
    expect(workbenchSourceRevision("/workspace", head)).toMatchObject({
      paths: ["app.ts", "archive.ts"], deletedPaths: ["app.ts"], omittedPaths: ["other.yaml"],
    });
    const partialSource = readWorkbenchSource("/workspace", ["app.ts", "archive.ts"], head);
    expect(readWorkbenchPrDiff("/workspace", partialSource!, head)?.omittedPaths).toEqual(["other.yaml"]);
    expect(readWorkbenchSource("/workspace", ["other.yaml"], head, true)).toBeUndefined();

    const empty = await captureWorkbenchSource(folder, [...prArgs, metadataBase, "--allow-partial"]);
    vi.mocked(readFolderFile).mockReturnValue(JSON.stringify(empty));
    expect(workbenchDiffPaths("/workspace", metadataBase)).toEqual([]);
    expect(workbenchEmptyPrRevision("/workspace", metadataBase)).toEqual({
      head: partialHead, base: metadataBase, partialPr: true, omittedPaths: ["other.yaml"],
    });

    if (process.platform !== "win32") {
      git("config", "core.filemode", "true");
      chmodSync(join(folder, "archive.ts"), 0o755);
      git("commit", "-qam", "mark archive executable");
      const modeOnly = await captureWorkbenchSource(folder, [...prArgs, partialHead, "--allow-partial"]);
      expect(modeOnly).toMatchObject({
        diff: { base: partialHead, partialPr: true, omittedPaths: ["archive.ts"] }, files: [],
      });
    }
    writeFileSync(join(folder, "blank.ts"), "  \n");
    git("add", "blank.ts");
    git("commit", "-qm", "add blank source");
    const blankBase = git("rev-parse", "HEAD");
    git("rm", "-q", "blank.ts");
    writeFileSync(join(folder, "archive.ts"), content + "export const retained = true;\n");
    git("add", "archive.ts");
    git("commit", "-qm", "delete blank source and update archive");
    expect(await captureWorkbenchSource(folder, [...prArgs, blankBase, "--allow-partial"])).toMatchObject({
      diff: { base: blankBase, omittedPaths: ["blank.ts"], prFiles: [{ path: "archive.ts" }] },
      files: [{ path: "archive.ts" }],
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// This case writes and commits more than 2,000 real files to exercise the manifest limit.
it("pins named proxy and build configuration for advisory verification", { timeout: 120_000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "workbench-verification-config-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    git("init");
    const apache = "Options -Indexes\n";
    writeFileSync(join(folder, "httpd.conf"), apache);
    writeFileSync(join(folder, "pom.xml"), "<project/>\n");
    writeFileSync(join(folder, "unrelated.conf"), "sample = true\n");
    writeFileSync(join(folder, "apache2.conf"), Buffer.from([0, 1, 2]));
    git("add", ".");
    git("commit", "-qm", "configuration");
    expect((await captureWorkbenchSource(folder))?.files.map(file => file.path)).toEqual(["httpd.conf", "pom.xml"]);
    const manifest = await captureWorkbenchSource(folder, [], { sourceVerification: true });
    expect(manifest?.files.map(file => file.path)).toEqual(["httpd.conf", "pom.xml"]);
    for (let i = 0; i < 2001; i++) writeFileSync(join(folder, `module-${i}.ts`), "export {};\n");
    git("add", ".");
    git("commit", "-qm", "unrelated source inventory");
    expect(await captureWorkbenchSource(folder, [], { sourceVerification: true })).toBeUndefined();
    const explicit = await captureWorkbenchSource(folder, ["--source-file=httpd.conf"], { sourceVerification: true });
    expect(explicit?.head).toBe(git("rev-parse", "HEAD"));
    expect(explicit?.files.map(file => file.path)).toEqual(["httpd.conf"]);
    expect(await captureWorkbenchSource(folder, ["--source-file", "../httpd.conf"], { sourceVerification: true })).toBeUndefined();
    vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
    vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "httpd.conf" ? apache : JSON.stringify(explicit));
    const revision = { head: git("rev-parse", "HEAD") };
    expect(readWorkbenchCommittedText("/workspace", revision, ["httpd.conf"], 1024)).toEqual(new Map([["httpd.conf", apache]]));
    expect(() => readWorkbenchCommittedText("/workspace", revision, ["unrelated.conf"], 1024)).toThrow();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
