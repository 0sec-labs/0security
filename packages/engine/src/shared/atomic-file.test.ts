import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileOnce, writeFileAtomic } from "./atomic-file.js";

describe("atomic file writes", () => {
  it("createFileOnce publishes complete content once and leaves the first writer's file alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-atomic-"));
    try {
      const path = join(dir, "engine-id");
      expect(createFileOnce(path, "engine-first\n")).toBe(true);
      expect(createFileOnce(path, "engine-second\n")).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("engine-first\n");
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["engine-id"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("writeFileAtomic replaces the content and leaves no temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-atomic-"));
    try {
      const path = join(dir, "state.json");
      writeFileAtomic(path, "one");
      writeFileAtomic(path, "two");
      expect(readFileSync(path, "utf8")).toBe("two");
      expect(readdirSync(dir)).toEqual(["state.json"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
