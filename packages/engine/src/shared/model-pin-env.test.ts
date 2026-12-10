import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BashRunOptions } from "../agent/tools/exec-helpers.js";

let capturedEnv: Record<string, string> | undefined;

vi.mock("../agent/tools/exec-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent/tools/exec-helpers.js")>();
  return {
    ...actual,
    runBashWithWallclock: async (_command: string, opts: BashRunOptions) => {
      capturedEnv = opts.env;
      return { kind: "exit" as const, exitCode: 0, combined: "ok" };
    },
  };
});

import { ToolExecutor } from "../agent/tools.js";
import { modelPinEnv } from "./sanitized-env.js";

const dirs: string[] = [];
afterEach(() => {
  capturedEnv = undefined;
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("modelPinEnv", () => {
  it("names the thread's provider and model", () => {
    expect(modelPinEnv({ provider: "azure", model: "DeepSeek-V4-Flash" })).toEqual({ ZERO_SELECTED_PROVIDER: "azure", ZERO_MODEL: "DeepSeek-V4-Flash" });
  });
  it("exports nothing it cannot name, and never a model without its provider", () => {
    expect(modelPinEnv(undefined)).toEqual({});
    expect(modelPinEnv({ provider: "pi-ai", model: "x" })).toEqual({});
    expect(modelPinEnv({ model: "gpt-6-luna" })).toEqual({});
    expect(modelPinEnv({ provider: "openai", model: "unknown" })).toEqual({ ZERO_SELECTED_PROVIDER: "openai" });
  });
});

describe("a thread's shell keeps the thread's connection", () => {
  it("passes the provider and model to a nested `0` command, and follows a later change", async () => {
    const ws = mkdtempSync(join(tmpdir(), "0-pin-ws-"));
    dirs.push(ws);
    vi.stubEnv("ZERO_SANDBOX", "off");
    // The operator's shell has a ChatGPT sign-in style choice; the shell the model gets must not inherit a different one.
    vi.stubEnv("ZERO_SELECTED_PROVIDER", "chatgpt-codex");
    vi.stubEnv("ZERO_MODEL", "gpt-6-luna");
    let current = { provider: "openai", model: "gpt-6-luna" };
    const executor = new ToolExecutor({
      target: "local", scanId: "scan-pin", findings: [], attackResults: [], targetInfo: {}, scopePath: ws, workspaceRoot: ws, approvals: "auto",
      get modelPin() { return current; },
    }, null);
    try {
      expect((await executor.execute({ name: "bash", arguments: { command: "0 scan ." } })).success).toBe(true);
      expect(capturedEnv!["ZERO_SELECTED_PROVIDER"]).toBe("openai");
      expect(capturedEnv!["ZERO_MODEL"]).toBe("gpt-6-luna");
      current = { provider: "azure", model: "DeepSeek-V4-Flash" };
      await executor.execute({ name: "bash", arguments: { command: "0 scan ." } });
      expect(capturedEnv!["ZERO_SELECTED_PROVIDER"]).toBe("azure");
      expect(capturedEnv!["ZERO_MODEL"]).toBe("DeepSeek-V4-Flash");
    } finally {
      await executor.cleanup();
    }
  });
});
