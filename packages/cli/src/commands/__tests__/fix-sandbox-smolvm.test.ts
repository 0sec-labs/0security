import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContainerRunner } from "@0/engine";

type StepRequest = Parameters<ContainerRunner["run"]>[0];
import { runInSandbox } from "../fix-sandbox.js";
import { runInSmolvmSandbox } from "../fix-sandbox-smolvm.js";
import { sandboxSpec, type FixOptions } from "../fix.js";

const DIGEST = `sha256:${"d".repeat(64)}`;
const base: FixOptions = { budget: "3", timeout: "60", pr: true, sandbox: "smolvm", test: ["make test"] };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });
function tree(): string {
  const dir = mkdtempSync(join(tmpdir(), "0-vm-tree-")); roots.push(dir);
  mkdirSync(join(dir, ".git")); writeFileSync(join(dir, ".git", "config"), "secret"); writeFileSync(join(dir, "Makefile"), "test:\n\ttrue\n");
  return dir;
}
function fakeRunner(outcome: Awaited<ReturnType<ContainerRunner["run"]>>, seen: StepRequest[] = []): ContainerRunner {
  return { isolation: "container", probe: async () => ({ ok: true, runtime: "fake" }), run: async (request) => { seen.push(request); return outcome; } };
}

describe("findings fix --sandbox smolvm", () => {
  const linux = process.platform === "linux";
  it("is offline and takes the image from the operator, not from flags or the repository", () => {
    for (const extra of [{ sandboxImage: "a:1" }, { sandboxNetwork: true }, { sandboxSetup: ["mvn test"] }, { sandboxMavenSettings: "/s.xml" }]) {
      expect(() => sandboxSpec({ ...base, ...extra }, { ZERO_SMOLVM_IMAGE_DIGEST: DIGEST })).toThrow(/offline and uses the operator-approved image|requires an online/);
    }
  });
  it.skipIf(!linux)("returns a guest spec labelled with the pinned digest and no network", () => {
    expect(sandboxSpec(base, { ZERO_SMOLVM_IMAGE_DIGEST: DIGEST })).toEqual({ image: `smolvm:${DIGEST}`, network: false, backend: "smolvm" });
    expect(() => sandboxSpec({ ...base, test: [] }, {})).toThrow(/--test/);
  });
  it.skipIf(linux)("is refused off Linux with a pointer to the right backend", () => {
    expect(() => sandboxSpec(base, {})).toThrow(/Linux host with KVM/);
  });
  it("dispatches to the guest runner, never to Docker or the host", async () => {
    const seen: StepRequest[] = [];
    const dir = tree();
    const result = await runInSmolvmSandbox(dir, "make test", "smolvm:x, network off", { runner: fakeRunner({ exitCode: 0, output: "ok", timedOut: false, durationMs: 1 }, seen) });
    expect(result).toEqual({ command: "make test", code: 0, output: "ok", sandbox: "smolvm:x, network off" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ network: "none", command: "make test" });
    expect(seen[0]!.dir).not.toBe(dir);
  });
  it("passes cancellation to the active guest runner", async () => {
    const controller = new AbortController();
    const runner = fakeRunner({ exitCode: null, output: "", timedOut: false, durationMs: 0 });
    runner.run = vi.fn(async request => {
      expect(request.signal).toBe(controller.signal);
      controller.abort();
      return { exitCode: null, output: "", timedOut: false, durationMs: 0 };
    });
    const result = await runInSmolvmSandbox(tree(), "make test", "offline guest", { runner, signal: controller.signal });
    expect(result).toMatchObject({ code: 130, output: "Check cancelled." });
    expect(runner.run).toHaveBeenCalledOnce();
  });
  it("a missing KVM or bad image is a failed check (125), never a pass", async () => {
    const result = await runInSmolvmSandbox(tree(), "make test", "l", { runner: fakeRunner({ exitCode: null, output: "", timedOut: false, durationMs: 0, infraError: "/dev/kvm does not exist" }) });
    expect(result.code).toBe(125);
    expect(result.output).toContain("/dev/kvm does not exist");
  });
  it("maps a timeout to 124 and keeps the guest's failing exit code", async () => {
    expect((await runInSmolvmSandbox(tree(), "x", "l", { runner: fakeRunner({ exitCode: null, output: "", timedOut: true, durationMs: 1 }) })).code).toBe(124);
    expect((await runInSmolvmSandbox(tree(), "x", "l", { runner: fakeRunner({ exitCode: 2, output: "bad", timedOut: false, durationMs: 1 }) })).code).toBe(2);
  });
  it.skipIf(linux)("runInSandbox with the smolvm backend off Linux fails the check without starting anything", async () => {
    const result = await runInSandbox(tree(), "make test", { image: "smolvm:x", network: false, backend: "smolvm" }, { env: {} });
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/microVM profile|sandbox could not run/);
  });
});
