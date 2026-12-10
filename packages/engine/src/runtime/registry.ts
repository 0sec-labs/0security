import type { RuntimeType } from "./types.js";

const SUBPROCESS_RUNTIMES = ["claude", "codex"] as const;

/** Detect installed subprocess adapters for diagnostics. */
export async function detectAvailableRuntimes(): Promise<Set<RuntimeType>> {
  const { ProcessRuntime } = await import("./process.js");
  const available = new Set<RuntimeType>();
  await Promise.all(SUBPROCESS_RUNTIMES.map(async (type) => {
    const runtime = new ProcessRuntime({ type, timeout: 5_000 });
    if (await runtime.isAvailable()) available.add(type);
  }));
  return available;
}
