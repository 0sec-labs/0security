import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderPathProblem, readFolderFile, writeFolderFile } from "./folder-files.js";

const dirs: string[] = [];
const make = () => { const dir = mkdtempSync(join(tmpdir(), "ff-test-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const rel = join(".0", "threat-model.md");

describe("folder files", () => {
  it("reads and writes normal paths and creates parent folders", () => {
    const dir = make();
    expect(folderPathProblem(dir, rel)).toBeUndefined();
    writeFolderFile(dir, rel, "one");
    writeFolderFile(dir, rel, "two words");
    expect(readFolderFile(dir, rel)).toBe("two words");
    expect(readFileSync(join(dir, rel), "utf8")).toBe("two words");
    expect(readFolderFile(dir, "missing/none.md")).toBeUndefined();
    expect(folderPathProblem(join(dir, "no-such-folder"), rel)).toBeUndefined();
  });

  it("refuses a link for a folder, for the file, and for a folder that is really a file", () => {
    const outside = make(); writeFileSync(join(outside, "threat-model.md"), "secret");
    const a = make(); symlinkSync(outside, join(a, ".0"));
    expect(folderPathProblem(a, rel)).toMatch(/^\.0 is a symbolic link/);
    expect(readFolderFile(a, rel)).toBeUndefined();
    expect(() => writeFolderFile(a, rel, "x")).toThrow(/symbolic link/);
    const b = make(); mkdirSync(join(b, ".0")); symlinkSync(join(outside, "threat-model.md"), join(b, rel));
    expect(folderPathProblem(b, rel)).toMatch(/threat-model\.md is a symbolic link/);
    expect(readFolderFile(b, rel)).toBeUndefined();
    expect(() => writeFolderFile(b, rel, "x")).toThrow(/symbolic link/);
    const c = make(); writeFileSync(join(c, ".0"), "file");
    expect(folderPathProblem(c, rel)).toMatch(/not a regular folder/);
    expect(readFileSync(join(outside, "threat-model.md"), "utf8")).toBe("secret");
  });

  it("a link swapped in after the check does not redirect the write", () => {
    const outside = make(); writeFileSync(join(outside, "threat-model.md"), "secret");
    const a = make(); mkdirSync(join(a, ".0"));
    expect(() => writeFolderFile(a, rel, "x", 0o600, { afterCheck: () => symlinkSync(join(outside, "threat-model.md"), join(a, rel)) })).toThrow();
    expect(readFileSync(join(outside, "threat-model.md"), "utf8")).toBe("secret");
    const b = make(); mkdirSync(join(b, ".0")); writeFileSync(join(b, rel), "mine");
    expect(() => writeFolderFile(b, rel, "x", 0o600, { afterCheck: () => { renameSync(join(b, ".0"), join(b, "old")); symlinkSync(outside, join(b, ".0")); } })).toThrow(/symbolic link|changed/);
    expect(readFileSync(join(outside, "threat-model.md"), "utf8")).toBe("secret");
    expect(lstatSync(join(b, ".0")).isSymbolicLink()).toBe(true);
  });

  it("a link swapped in after the check does not redirect the read", () => {
    const outside = make(); writeFileSync(join(outside, "threat-model.md"), "secret");
    const a = make(); mkdirSync(join(a, ".0")); writeFileSync(join(a, rel), "mine");
    expect(readFolderFile(a, rel, { afterCheck: () => { rmSync(join(a, rel)); symlinkSync(join(outside, "threat-model.md"), join(a, rel)); } })).toBeUndefined();
  });
});
