import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ApalacheBackend, QuintBackend, TlcBackend } from "./state-machine-runner.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sm-runner-test-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("state-machine-runner input safety", () => {
  it("refuses combining inline spec with specPath and leaves caller file untouched", async () => {
    const dir = tempDir();
    const victim = join(dir, "Spec.tla");
    writeFileSync(victim, "ORIGINAL", "utf8");

    for (const backend of [
      new QuintBackend(process.execPath),
      new ApalacheBackend(process.execPath),
      new TlcBackend(process.execPath),
    ]) {
      const res = await backend.check({
        kind: "state-machine",
        specPath: victim,
        inline: "OVERWRITTEN",
        invariant: "ValidInv",
        timeoutMs: 1_000,
      });
      expect(res.status).toBe("error");
      expect(res.detail).toMatch(/inline.*specPath/i);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    }
  });

  it("rejects invalid invariant names before invoking solver or writing cfg", async () => {
    const dir = tempDir();
    const spec = join(dir, "Spec.tla");
    writeFileSync(spec, "---- MODULE Spec ----\n====", "utf8");

    for (const badInv of ["--help", "Inv\nCONSTRAINT Evil", "a b", ""]) {
      for (const backend of [
        new QuintBackend(process.execPath),
        new ApalacheBackend(process.execPath),
        new TlcBackend(process.execPath),
      ]) {
        const res = await backend.check({
          kind: "state-machine",
          specPath: spec,
          invariant: badInv,
          timeoutMs: 1_000,
        });
        expect(res.status).toBe("error");
        expect(res.detail).toMatch(/invalid invariant/i);
      }
    }
    expect(existsSync(join(dir, "Spec.cfg"))).toBe(false);
  });

  it("does not write generated TLC .cfg beside caller specPath", async () => {
    const dir = tempDir();
    const spec = join(dir, "Spec.tla");
    writeFileSync(spec, "---- MODULE Spec ----\n====", "utf8");

    const backend = new TlcBackend(process.execPath);
    await backend.check({
      kind: "state-machine",
      specPath: spec,
      invariant: "SafeInv",
      timeoutMs: 1_000,
    });
    expect(existsSync(join(dir, "Spec.cfg"))).toBe(false);
  });

  it("accepts valid inline specs and valid invariant names", async () => {
    const fakeSolver = new QuintBackend(process.execPath);
    const res = await fakeSolver.check({
      kind: "state-machine",
      inline: "module M {}",
      invariant: "SingleCouponValue_1",
      timeoutMs: 1_000,
    });
    expect(res.detail ?? "").not.toMatch(/inline.*specPath|invalid invariant/i);
  });
});
