import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanScope } from "./inventory-options.js";
import { UsageError } from "./commands/output.js";

const diff = async (_folder: string, ref: string): Promise<string[]> => { if (ref === "bad") throw new Error("no ref"); return ["changed.js"]; };
const listFile = (text: string): string => { const file = join(mkdtempSync(join(tmpdir(), "0-scope-")), "list.txt"); writeFileSync(file, text); return file; };

describe("scanScope", () => {
  it("is undefined without --diff or --only-files", async () => {
    expect(await scanScope("/f", "f", {}, diff)).toBeUndefined();
  });
  it("reads --only-files: trims, drops blanks, comments and duplicates", async () => {
    expect(await scanScope("/f", "f", { onlyFiles: listFile("a.js\n\n# note\n ./src/b.js \na.js\n") }, diff)).toEqual(["a.js", "src/b.js"]);
  });
  it("refuses an empty list, an unreadable list and paths that leave the folder", async () => {
    await expect(scanScope("/f", "f", { onlyFiles: listFile("\n# only a comment\n") }, diff)).rejects.toBeInstanceOf(UsageError);
    await expect(scanScope("/f", "f", { onlyFiles: "/nonexistent/list.txt" }, diff)).rejects.toThrow(/cannot be read/);
    await expect(scanScope("/f", "f", { onlyFiles: listFile("../etc/passwd\n") }, diff)).rejects.toThrow(/not a path inside/);
    await expect(scanScope("/f", "f", { onlyFiles: listFile("/etc/passwd\n") }, diff)).rejects.toThrow(/not a path inside/);
  });
  it("refuses --only-files together with --diff", async () => {
    await expect(scanScope("/f", "f", { onlyFiles: listFile("a.js\n"), diff: "main" }, diff)).rejects.toThrow(/use one/);
  });
  it("keeps --diff behaviour", async () => {
    expect(await scanScope("/f", "f", { diff: "main" }, diff)).toEqual(["changed.js"]);
    await expect(scanScope("/f", "f", { diff: "bad" }, diff)).rejects.toThrow(/not a git ref/);
  });
});
