import { afterEach, describe, expect, it, vi } from "vitest";
import { installChildCleanup } from "./child-lifecycle.js";
import { INTERRUPT_CAP_MS, trapInterrupts, type InterruptHost } from "./scan-interrupt.js";

function host() {
  const handlers = new Map<string, () => void>();
  const exit = vi.fn();
  const fake: InterruptHost = { on: (signal, handler) => { handlers.set(signal, handler); }, off: (signal) => { handlers.delete(signal); }, exit };
  return { fake, handlers, exit };
}

describe("trapInterrupts", () => {
  it("notes SIGINT and answers 130", () => {
    const h = host();
    const trap = trapInterrupts(h.fake);
    expect(trap.requested()).toBe(false);
    h.handlers.get("SIGINT")!();
    expect(trap.requested()).toBe(true);
    expect(trap.signal()).toBe("SIGINT");
    expect(trap.exitCode()).toBe(130);
    expect(h.exit).not.toHaveBeenCalled();
  });
  it("notes SIGTERM and answers 143", () => {
    const h = host();
    const trap = trapInterrupts(h.fake);
    h.handlers.get("SIGTERM")!();
    expect(trap.exitCode()).toBe(143);
  });
  it("exits at once on a second signal, with the code of the first", () => {
    const h = host();
    trapInterrupts(h.fake);
    h.handlers.get("SIGTERM")!();
    h.handlers.get("SIGINT")!();
    expect(h.exit).toHaveBeenCalledWith(143);
  });
  it("removes its handlers on dispose", () => {
    const h = host();
    trapInterrupts(h.fake).dispose();
    expect(h.handlers.size).toBe(0);
  });
});

describe("trapInterrupts and the child cleanup", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("leaves the children running on the first signal so the scan can write its report, then lets the cleanup take a second one", () => {
    const handlers = new Map<string, () => void>();
    const proc = { on: (signal: string, handler: () => void) => { handlers.set(signal, handler); return proc; }, off: () => proc, once: () => proc } as never;
    const registry = { size: 1, terminateAll: vi.fn(), killAll: vi.fn(), pids: () => [1] } as never;
    const exit = vi.fn();
    const remove = installChildCleanup({ proc, exit, registry });
    const trap = trapInterrupts({ on: () => {}, off: () => {}, exit });
    handlers.get("SIGTERM")!();
    expect((registry as { terminateAll: () => void }).terminateAll).not.toHaveBeenCalled();
    expect(trap.requested()).toBe(false); // the cleanup alone does not note it: the trap's own listener does
    handlers.get("SIGTERM")!();
    expect((registry as { terminateAll: () => void }).terminateAll).toHaveBeenCalled();
    trap.dispose();
    remove();
  });

  it("exits with the signal's code when the wind-down hangs past the cap", () => {
    vi.useFakeTimers();
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    const trap = trapInterrupts({ on: (signal, handler) => { handlers.set(signal, handler); }, off: () => {}, exit });
    handlers.get("SIGINT")!();
    vi.advanceTimersByTime(INTERRUPT_CAP_MS + 1);
    expect(exit).toHaveBeenCalledWith(130);
    trap.dispose();
  });
});

