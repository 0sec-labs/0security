import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { scannerById } from "@0/engine/shared";
import { createHash } from "node:crypto";
import { foxguardStatus, scannerBinary } from "./prepass.js";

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

describe("foxguardStatus", () => {
  const script = "#!/bin/sh\necho foxguard 9.9.9\n";
  function install(record?: string): { env: NodeJS.ProcessEnv; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "prepass-fg-test-"));
    scratches.push(dir);
    writeFileSync(join(dir, "foxguard"), script, { mode: 0o755 });
    if (record !== undefined) writeFileSync(join(dir, ".foxguard.sha256"), `${record}\n`);
    return { env: { ZERO_FOXGUARD_PATH: join(dir, "foxguard"), PATH: "" }, dir };
  }
  // POSIX-only by design: the stand-in foxguard binary is a #!/bin/sh script, which Windows cannot spawn.
  it.skipIf(process.platform === "win32")("reports the version and a checksum that matches the installer's record", async () => {
    const { env, dir } = install(createHash("sha256").update(script).digest("hex"));
    expect(await foxguardStatus(env)).toEqual({ installed: true, path: join(dir, "foxguard"), version: "foxguard 9.9.9", checksum: "matches" });
  });
  it("reports a changed binary and a missing record", async () => {
    expect((await foxguardStatus(install("0".repeat(64)).env)).checksum).toBe("differs");
    expect((await foxguardStatus(install().env)).checksum).toBe("no record");
  });
  // POSIX-only by design: the stand-in foxguard binary is a #!/bin/sh script, which Windows cannot spawn.
  it.skipIf(process.platform === "win32")("finds a copy that is only on PATH, as the pre-pass does, and the copy under the 0 state directory", async () => {
    const home = mkdtempSync(join(tmpdir(), "prepass-fg-home-"));
    scratches.push(home);
    vi.stubEnv("HOME", home);
    try {
      const { dir } = install();
      expect(await foxguardStatus({ PATH: dir })).toMatchObject({ installed: true, path: join(dir, "foxguard"), version: "foxguard 9.9.9" });
      mkdirSync(join(home, ".0", "bin"), { recursive: true });
      writeFileSync(join(home, ".0", "bin", "foxguard"), script, { mode: 0o755 });
      expect(await foxguardStatus({ PATH: "" })).toMatchObject({ installed: true, path: join(home, ".0", "bin", "foxguard") });
    } finally { vi.unstubAllEnvs(); }
  });
  it("reports not installed without touching anything", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prepass-fg-test-"));
    scratches.push(dir);
    vi.stubEnv("HOME", dir);
    try { expect(await foxguardStatus({ ZERO_FOXGUARD_PATH: join(dir, "missing"), PATH: "" })).toEqual({ installed: false }); } finally { vi.unstubAllEnvs(); }
  });
});
