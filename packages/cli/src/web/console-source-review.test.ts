import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeApiRuntime } from "@0/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedSession } from "./console-gateway-types.js";
import { preflightConsoleSourceReview } from "./console-source-review.js";

vi.mock("../console-execution.js", () => ({ consoleExecutionProfile: () => "local" }));

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fixture(overrides: Partial<ManagedSession> = {}, baseUrl = "https://api.openai.com/v1") {
  const workspacePath = realpathSync.native(mkdtempSync(join(tmpdir(), "0-remote-source-preflight-")));
  roots.push(workspacePath);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd: workspacePath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init");
  writeFileSync(join(workspacePath, "review.ts"), "export const retentionDays = 30;\n");
  git("add", "review.ts");
  git("commit", "-m", "fixture");
  const head = git("rev-parse", "HEAD");
  const runtime = createNativeApiRuntime({ type: "api", provider: "openai", model: "gpt-6-luna", timeout: 1000,
    env: { OPENAI_API_KEY: "fixture-account-key", OPENAI_BASE_URL: baseUrl, OPENAI_WIRE_API: "responses", ZERO_LLM_FALLBACK: "" } });
  const managed = { workspacePath, runtime, costCeilingUsd: 1, executionEpoch: 0, initialMessages: [],
    session: { messages: [] }, status: "ready", role: "review", execution: { backend: "local", status: "ready", workspacePath },
    pending: new Map(), queued: [], usage: { inputTokens: 0, outputTokens: 0 },
    ...overrides } as ManagedSession;
  const request = { version: 1, head, paths: ["review.ts"] };
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Preflight must not dispatch"));
  return { managed, request, head, fetch, workspacePath };
}

describe("server-owned bounded source review preflight", () => {
  it("pins server-owned source and the captured model with a verified ceiling and no provider dispatch", async () => {
    const { managed, request, head, fetch } = fixture();
    const result = await preflightConsoleSourceReview(managed, request);
    expect(result).toEqual({ version: 1, head, files: 1, model: "gpt-6-luna", maximumCostUsd: expect.any(Number) });
    expect(result.maximumCostUsd).toBeGreaterThan(0);
    expect(result.maximumCostUsd).toBeLessThan(1);
    expect(JSON.stringify(result)).not.toMatch(/fixture-account-key|retentionDays/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects caller overrides, Git drift, unsafe paths, an incompatible route, or insufficient budget", async () => {
    const { managed, request, fetch, workspacePath } = fixture();
    await expect(preflightConsoleSourceReview(managed, { ...request, workspacePath })).rejects.toMatchObject({ statusCode: 400 });
    await expect(preflightConsoleSourceReview(managed, { ...request, paths: ["../review.ts"] })).rejects.toMatchObject({ statusCode: 409 });
    await expect(preflightConsoleSourceReview(managed, { ...request, head: "f".repeat(40) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(preflightConsoleSourceReview({ ...managed, costCeilingUsd: 0.000001 }, request)).rejects.toMatchObject({ statusCode: 409 });
    await expect(preflightConsoleSourceReview({ ...managed, configuration: Promise.resolve() }, request)).rejects.toMatchObject({ statusCode: 409 });
    writeFileSync(join(workspacePath, "review.ts"), "export const retentionDays = 90;\n");
    await expect(preflightConsoleSourceReview(managed, request)).rejects.toMatchObject({ statusCode: 409 });
    expect(fetch).not.toHaveBeenCalled();
    const alternate = fixture({}, "https://proxy.example/v1");
    await expect(preflightConsoleSourceReview(alternate.managed, alternate.request)).rejects.toMatchObject({ statusCode: 409 });
    expect(alternate.fetch).not.toHaveBeenCalled();
  });
});
