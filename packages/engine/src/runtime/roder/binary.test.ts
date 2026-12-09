import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RODER_PATH_ENV,
  RODER_WASM_PATH_ENV,
  RoderBinaryError,
  findRoderBinary,
  resolveRoderBinary,
} from "./binary.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "roder-binary-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("roder binary discovery (strict ZERO_RODER_PATH only)", () => {
  it("returns undefined and throws actionable error naming both env vars when ZERO_RODER_PATH is unset", () => {
    const dir = makeTempDir();
    // Place an executable named `roder-0sec` on PATH and verify it is NEVER picked up.
    const onPath = join(dir, "roder-0sec");
    writeFileSync(onPath, "#!/bin/sh\nexit 0\n");
    chmodSync(onPath, 0o755);

    const env = { PATH: dir, HOME: dir } as NodeJS.ProcessEnv;
    expect(findRoderBinary(env)).toBeUndefined();
    expect(() => resolveRoderBinary(env)).toThrow(RoderBinaryError);
    expect(() => resolveRoderBinary(env)).toThrow(new RegExp(`${RODER_PATH_ENV}.*${RODER_WASM_PATH_ENV}`));
  });

  it("never falls back to ~/.0/bin or bare names on PATH", () => {
    const dir = makeTempDir();
    const homeBinDir = join(dir, ".0", "bin");
    mkdirSync(homeBinDir, { recursive: true });
    const homeBin = join(homeBinDir, "roder-0sec");
    writeFileSync(homeBin, "#!/bin/sh\nexit 0\n");
    chmodSync(homeBin, 0o755);

    expect(findRoderBinary({ HOME: dir, PATH: homeBinDir })).toBeUndefined();
    // Even setting ZERO_RODER_PATH to a bare executable name must not search PATH.
    expect(findRoderBinary({ ZERO_RODER_PATH: "roder-0sec", PATH: homeBinDir })).toBeUndefined();
  });

  it("resolves an existing executable file from ZERO_RODER_PATH", () => {
    const dir = makeTempDir();
    const bin = join(dir, "custom-roder");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);

    expect(findRoderBinary({ ZERO_RODER_PATH: bin })).toBe(bin);
    expect(resolveRoderBinary({ ZERO_RODER_PATH: `  ${bin}  ` })).toBe(bin);
  });

  it("rejects missing paths, directories, and non-executable files with clear diagnostics", () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing-roder");
    expect(findRoderBinary({ ZERO_RODER_PATH: missing })).toBeUndefined();
    expect(() => resolveRoderBinary({ ZERO_RODER_PATH: missing })).toThrow(/does not exist/);
    expect(() => resolveRoderBinary({ ZERO_RODER_PATH: missing })).toThrow(/ZERO_RODER_WASM_PATH/);

    expect(findRoderBinary({ ZERO_RODER_PATH: dir })).toBeUndefined();
    expect(() => resolveRoderBinary({ ZERO_RODER_PATH: dir })).toThrow(/not a file/);

    const nonExec = join(dir, "not-exec");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n");
    chmodSync(nonExec, 0o644);
    expect(findRoderBinary({ ZERO_RODER_PATH: nonExec })).toBeUndefined();
    expect(() => resolveRoderBinary({ ZERO_RODER_PATH: nonExec })).toThrow(/not executable/);
  });

  it("checks .exe suffix candidate on win32 when omitted", () => {
    const dir = makeTempDir();
    const winBin = join(dir, "roder-0sec.exe");
    writeFileSync(winBin, "stub");
    chmodSync(winBin, 0o755);

    expect(findRoderBinary({ ZERO_RODER_PATH: join(dir, "roder-0sec") }, "win32")).toBe(winBin);
  });
});
