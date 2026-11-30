import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { scannerById } from "@0/engine/shared";
import { scannerBinary } from "./prepass.js";

const spec = scannerById("foxguard")!;
const scratches: string[] = [];
function makeDir(...names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "prepass-bin-test-"));
  scratches.push(dir);
  for (const name of names) writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("scannerBinary", () => {
  it("foxguard reads its path from ZERO_FOXGUARD_PATH", () => {
    expect(spec.pathEnv).toBe("ZERO_FOXGUARD_PATH");
  });

  it("win32 prefers the .exe next to an extensionless explicit path", () => {
    const dir = makeDir("foxguard.exe", "foxguard");
    expect(scannerBinary(spec, { ZERO_FOXGUARD_PATH: join(dir, "foxguard") }, "win32")).toBe(join(dir, "foxguard.exe"));
  });

  it("win32 resolves a bare name against PATH and returns an absolute path", () => {
    const dir = makeDir("foxguard.exe");
    expect(scannerBinary(spec, { ZERO_FOXGUARD_PATH: "foxguard.exe", PATH: dir }, "win32")).toBe(join(dir, "foxguard.exe"));
  });

  it("win32 never returns a bare name when nothing is found", () => {
    // A copy in the machine's own `0` bin directory may legitimately be found; what must never come back is a bare name.
    const found = scannerBinary(spec, { ZERO_FOXGUARD_PATH: "foxguard.exe", PATH: "" }, "win32");
    expect(found === undefined || isAbsolute(found)).toBe(true);
  });

  it("linux does not report a missing ZERO_FOXGUARD_PATH=foxguard.exe as found", () => {
    expect(scannerBinary(spec, { ZERO_FOXGUARD_PATH: "foxguard.exe", PATH: "" }, "linux")).not.toBe("foxguard.exe");
  });

  it("linux accepts an existing explicit path and keeps the bare command fallback", () => {
    const dir = makeDir("foxguard");
    expect(scannerBinary(spec, { ZERO_FOXGUARD_PATH: join(dir, "foxguard") }, "linux")).toBe(join(dir, "foxguard"));
    expect(scannerBinary(spec, {}, "linux")).toBeDefined();
  });
});
