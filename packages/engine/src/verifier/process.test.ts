import { describe, expect, it } from "vitest";
import { exec } from "./process.js";

const posix = process.platform !== "win32";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("exec", () => {
  it("returns output and exit code", async () => {
    const r = await exec("sh", ["-c", "echo hi; exit 3"], { timeoutMs: 5_000 });
    expect(r.code).toBe(3);
    expect(r.output.trim()).toBe("hi");
    expect(r.timedOut).toBe(false);
  });

  it.runIf(posix)("a timeout kills grandchildren that hold the pipes", async () => {
    const started = Date.now();
    // The shell starts a long sleep that inherits stdout, prints its pid, then waits.
    const r = await exec("sh", ["-c", "sleep 30 & echo $!; wait"], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(r.output.trim().split(/\s+/)[0]);
    expect(pid).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false);
  });

  it.runIf(posix)("does not hang when the child exits but a grandchild keeps the pipes open", async () => {
    const started = Date.now();
    const r = await exec("sh", ["-c", "sleep 30 & echo $!; exit 0"], { timeoutMs: 20_000 });
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(r.output.trim().split(/\s+/)[0]);
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false);
  });

  it.runIf(posix)("abort kills the process group", async () => {
    const controller = new AbortController();
    const p = exec("sh", ["-c", "sleep 30"], { timeoutMs: 20_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const r = await p;
    expect(r.spawnError).toMatch(/abort/i);
  });
});
