import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostedSandboxProvider } from "@0/engine";
import { saveHostedSandboxConfig } from "@0/engine";
import { runHostedSandboxCommand } from "../hosted-sandbox.js";

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "0-hosted-cli-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function harness() {
  const home = temp();
  const workspace = temp();
  writeFileSync(join(workspace, "a.txt"), "a");
  writeFileSync(join(workspace, ".env"), "SECRET=1");
  const events: string[] = [];
  const provider: HostedSandboxProvider = { id: "e2b", async create() {
    events.push("create");
    return { id: "s", workspaceDir: "w", network: "n",
      async exec() { events.push("exec"); return { exitCode: 0, stdout: "out\n", stderr: "", timedOut: false }; },
      async writeFile(path) { events.push(`write:${path}`); }, async readFile() { return undefined; },
      async destroy() { events.push("destroy"); } };
  } };
  const out: string[] = []; const err: string[] = []; let code: number | undefined;
  const deps = { homeDir: home, provider, env: { E2B_API_KEY: "k" } as NodeJS.ProcessEnv, out: (l: string) => out.push(l), err: (l: string) => err.push(l), setExitCode: (c: number) => { code = c; } };
  return { home, workspace, events, out, err, deps, code: () => code };
}

describe("computers sandbox run", () => {
  it("sends nothing without operator configuration or without the acknowledgement", async () => {
    const h = harness();
    await runHostedSandboxCommand(["true"], { workspace: h.workspace, allowHostedSandbox: "e2b" }, h.deps);
    expect(h.code()).toBe(1);
    expect(h.err.join("\n")).toMatch(/No hosted sandbox is configured/);
    saveHostedSandboxConfig({ schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY", lifetimeMs: 60_000 }, h.home);
    await runHostedSandboxCommand(["true"], { workspace: h.workspace }, h.deps);
    expect(h.code()).toBe(1);
    expect(h.err.join("\n")).toMatch(/--allow-hosted-sandbox e2b/);
    expect(h.events).toEqual([]);
  });

  it("with configuration and acknowledgement prints the manifest, runs, and destroys; secrets are not uploaded", async () => {
    const h = harness();
    saveHostedSandboxConfig({ schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY", lifetimeMs: 60_000 }, h.home);
    await runHostedSandboxCommand(["echo", "hi"], { workspace: h.workspace, allowHostedSandbox: "e2b" }, h.deps);
    expect(h.code()).toBe(0);
    expect(h.events).toEqual(["create", "write:a.txt", "exec", "destroy"]);
    const shown = h.err.join("\n");
    expect(shown).toMatch(/upload\s+a\.txt/);
    expect(shown).toMatch(/skip\s+\.env\s+\(likely secret file\)/);
    expect(h.out).toEqual(["out"]);
  });

  it("a workspace file cannot select a provider", async () => {
    const h = harness();
    mkdirSync(join(h.workspace, ".0"));
    writeFileSync(join(h.workspace, ".0/hosted-sandbox.json"), JSON.stringify({ schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY" }));
    await runHostedSandboxCommand(["true"], { workspace: h.workspace, allowHostedSandbox: "e2b" }, h.deps);
    expect(h.code()).toBe(1);
    expect(h.events).toEqual([]);
  });
});
