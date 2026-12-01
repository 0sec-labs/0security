import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitHostedSandbox, hostedSandboxConfigPath, loadHostedSandboxConfig, saveHostedSandboxConfig, type HostedSandboxConfig } from "./config.js";
import { createE2bProvider } from "./e2b.js";
import { createVercelProvider, type VercelSdk } from "./vercel.js";
import { runInHostedSandbox } from "./session.js";
import { collectHostedWorkspace } from "./workspace.js";
import { startFakeE2b, type FakeE2b } from "./__tests__/fake-e2b-server.js";

const API_KEY = "e2b_SECRET_API_KEY_0123456789";
const MODEL_KEY = "sk-MODEL-CREDENTIAL-0123456789";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); });
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-hosted-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
async function server(): Promise<FakeE2b> { const s = await startFakeE2b(); cleanup.push(() => s.close()); return s; }

function workspaceFixture(): string {
  const dir = temp();
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "node_modules/x"), { recursive: true });
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, "build"));
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "README.md"), "hi\n");
  writeFileSync(join(dir, ".gitignore"), "build/\n*.log\n");
  writeFileSync(join(dir, "pkg/.gitignore"), "local.txt\n");
  writeFileSync(join(dir, "pkg/local.txt"), "ignored by the nested file");
  writeFileSync(join(dir, "pkg/kept.txt"), "kept");
  writeFileSync(join(dir, "build/out.js"), "ignored");
  writeFileSync(join(dir, "debug.log"), "ignored");
  writeFileSync(join(dir, ".env"), `MODEL=${MODEL_KEY}\nE2B=${API_KEY}\n`);
  writeFileSync(join(dir, ".env.example"), "MODEL=\n");
  writeFileSync(join(dir, "deploy.pem"), "-----BEGIN PRIVATE KEY-----");
  writeFileSync(join(dir, "node_modules/x/index.js"), "dep");
  writeFileSync(join(dir, ".git/config"), "[core]");
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(4096));
  symlinkSync("/etc/hosts", join(dir, "link"));
  return dir;
}
const e2b = (s: FakeE2b) => createE2bProvider({ apiKey: API_KEY, apiUrl: s.url });

describe("opt-in gate", () => {
  const config: HostedSandboxConfig = { schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY", lifetimeMs: 60_000 };
  it("refuses without a configured provider, without the acknowledgement, with a different provider, and without a key", () => {
    expect(() => admitHostedSandbox({ config: undefined, acknowledged: "e2b", env: { E2B_API_KEY: API_KEY } })).toThrow(/No hosted sandbox is configured/);
    expect(() => admitHostedSandbox({ config, acknowledged: undefined, env: { E2B_API_KEY: API_KEY } })).toThrow(/--allow-hosted-sandbox e2b/);
    expect(() => admitHostedSandbox({ config, acknowledged: "vercel", env: { E2B_API_KEY: API_KEY } })).toThrow(/does not match/);
    expect(() => admitHostedSandbox({ config, acknowledged: "e2b", env: {} })).toThrow(/Set E2B_API_KEY/);
    expect(admitHostedSandbox({ config, acknowledged: "e2b", env: { E2B_API_KEY: API_KEY } }).apiKey).toBe(API_KEY);
  });

  it("is operator-owned: a repository file cannot enable or select a provider, and a loose config file is refused", () => {
    const home = temp();
    const repo = workspaceFixture();
    mkdirSync(join(repo, ".0"));
    writeFileSync(join(repo, ".0/hosted-sandbox.json"), JSON.stringify({ schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY" }));
    writeFileSync(join(repo, "hosted-sandbox.json"), JSON.stringify({ schemaVersion: 1, provider: "e2b", apiKeyEnv: "E2B_API_KEY" }));
    const previous = process.cwd();
    process.chdir(repo);
    try { expect(loadHostedSandboxConfig(home)).toBeUndefined(); } finally { process.chdir(previous); }
    saveHostedSandboxConfig(config, home);
    expect(loadHostedSandboxConfig(home)?.provider).toBe("e2b");
    chmodSync(hostedSandboxConfigPath(home), 0o644);
    expect(() => loadHostedSandboxConfig(home)).toThrow(/private regular file/);
  });

  it("refuses a repository-style API URL that is not HTTPS or loopback", () => {
    const home = temp();
    expect(() => saveHostedSandboxConfig({ ...config, apiUrl: "http://evil.example.net" }, home)).toThrow(/HTTPS/);
    expect(() => saveHostedSandboxConfig({ ...config, lifetimeMs: 99 * 60_000 }, home)).toThrow(/lifetime/);
  });
});

describe("upload manifest and caps", () => {
  it("lists only what the run needs, honours .gitignore, and skips Git data, dependencies, secrets, symlinks and oversize files", async () => {
    const dir = workspaceFixture();
    const manifest = await collectHostedWorkspace(dir, { maxFileBytes: 1024 });
    expect(manifest.files.map(f => f.path).sort()).toEqual([".env.example", ".gitignore", "README.md", "pkg/.gitignore", "pkg/kept.txt", "src/app.ts"]);
    const skipped = Object.fromEntries(manifest.skipped.map(s => [s.path, s.reason]));
    expect(skipped[".env"]).toMatch(/secret/);
    expect(skipped["deploy.pem"]).toMatch(/secret/);
    expect(skipped[".git/"]).toMatch(/excluded/);
    expect(skipped["node_modules/"]).toMatch(/excluded/);
    expect(skipped["link"]).toMatch(/symbolic/);
    expect(skipped["big.bin"]).toMatch(/file cap/);
    expect(manifest.files.map(f => f.path)).not.toContain("build/out.js");
    expect(manifest.files.map(f => f.path)).not.toContain("pkg/local.txt");
  });

  it("refuses over the total or file-count cap before any request, and shows the manifest before the first request", async () => {
    const s = await server();
    const dir = workspaceFixture();
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxTotalBytes: 10, maxFileBytes: 1024 } })).rejects.toThrow(/upload cap/);
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxFiles: 2, maxFileBytes: 1024 } })).rejects.toThrow(/more than 2/);
    expect(s.requests).toHaveLength(0);
    let requestsAtManifest = -1;
    await runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 }, onManifest: () => { requestsAtManifest = s.requests.length; } });
    expect(requestsAtManifest).toBe(0);
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, onManifest: () => { throw new Error("operator declined"); } })).rejects.toThrow(/declined/);
    expect(s.created).toHaveLength(1);
  });
});

describe("E2B adapter against the loopback fake", () => {
  it("uploads the manifest, runs the command, returns output, destroys the sandbox, and requests no sandbox egress", async () => {
    const s = await server();
    const dir = workspaceFixture();
    const result = await runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "npm test", lifetimeMs: 90_000, caps: { maxFileBytes: 1024 } });
    expect(result).toMatchObject({ exitCode: 3, stdout: "hello from the sandbox\n", destroyed: true, uploadedFiles: 6 });
    expect([...s.files.keys()].sort()).toEqual(["workspace/.env.example", "workspace/.gitignore", "workspace/README.md", "workspace/pkg/.gitignore", "workspace/pkg/kept.txt", "workspace/src/app.ts"]);
    expect(s.created[0]).toMatchObject({ allow_internet_access: false, timeout: 90 });
    expect(s.commandLog[0]).toContain("npm test");
    expect(s.destroyed).toEqual(["sbx-test-1"]);
  });

  it("never puts the API key or a model credential in the sandbox: not in env, bodies, uploaded files or envd headers", async () => {
    const s = await server();
    const dir = workspaceFixture();
    process.env.OPENAI_API_KEY = MODEL_KEY;
    cleanup.push(() => { delete process.env.OPENAI_API_KEY; });
    await runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "env", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } });
    expect(s.created[0]).not.toHaveProperty("envVars");
    for (const r of s.requests) {
      expect(r.body.toString("latin1")).not.toContain(API_KEY);
      expect(r.body.toString("latin1")).not.toContain(MODEL_KEY);
      if (r.url === "/v2/sandboxes" || r.method === "DELETE") expect(r.headers["x-api-key"]).toBe(API_KEY);
      else { expect(r.headers["x-api-key"]).toBeUndefined(); expect(JSON.stringify(r.headers)).not.toContain(API_KEY); }
    }
    for (const body of s.files.values()) expect(body.toString()).not.toContain(MODEL_KEY);
  });

  it("destroys the sandbox when an upload fails, and when the caller aborts", async () => {
    const s = await server();
    const dir = workspaceFixture();
    s.failUploadAt = 2;
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/refused a file upload/);
    expect(s.destroyed).toEqual(["sbx-test-1"]);

    s.failUploadAt = undefined;
    s.hangCommand = true;
    const abort = new AbortController();
    const run = runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "sleep 999", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 }, signal: abort.signal });
    setTimeout(() => abort.abort(), 300);
    const outcome = await run.then(r => r, e => e as Error);
    expect(s.destroyed).toHaveLength(2);
    expect(outcome).toBeDefined();
  });

  it("enforces the lifetime cap locally and sends it to the vendor as the backstop", async () => {
    const s = await server();
    const dir = workspaceFixture();
    s.hangCommand = true;
    const started = Date.now();
    const outcome = await runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "sleep 999", lifetimeMs: 1500, caps: { maxFileBytes: 1024 } }).then(r => r, e => e as Error);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(s.created[0]!.timeout).toBe(2);
    expect(s.destroyed).toEqual(["sbx-test-1"]);
    expect(outcome instanceof Error ? true : (outcome as { timedOut: boolean }).timedOut).toBe(true);
  });

  it("rejects a file that grew after the manifest was shown", async () => {
    const s = await server();
    const dir = workspaceFixture();
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 },
      onManifest: () => { writeFileSync(join(dir, "README.md"), "x".repeat(500)); } })).rejects.toThrow(/changed after the manifest/);
    expect(s.destroyed).toEqual(["sbx-test-1"]);
  });
});

describe("Vercel adapter against a fake SDK", () => {
  function fakeSdk() {
    const calls: { create?: Record<string, unknown>; commands: string[][]; written: string[]; stopped: number } = { commands: [], written: [], stopped: 0 };
    const sdk: VercelSdk = { Sandbox: { async create(options) {
      calls.create = options;
      return {
        name: "vsbx",
        async runCommand(p) { calls.commands.push([p.cmd, ...(p.args ?? [])]); return { exitCode: 0, stdout: async () => "ok", stderr: async () => "" }; },
        async writeFiles(files) { for (const f of files) calls.written.push(f.path); },
        async readFileToBuffer() { return null; },
        async stop() { calls.stopped++; },
      };
    } } };
    return { sdk, calls };
  }

  it("requests deny-all, no snapshot and no env, keeps the token to the SDK call, and stops the sandbox", async () => {
    const { sdk, calls } = fakeSdk();
    const dir = workspaceFixture();
    const provider = createVercelProvider({ token: "vtok_SECRET", teamId: "team_1", projectId: "prj_1", loadSdk: async () => sdk });
    const result = await runInHostedSandbox({ provider, workspace: dir, command: "ls", lifetimeMs: 120_000, caps: { maxFileBytes: 1024 } });
    expect(result.destroyed).toBe(true);
    expect(calls.create).toMatchObject({ networkPolicy: "deny-all", persistent: false, timeout: 120_000 });
    expect(calls.create).not.toHaveProperty("env");
    expect(JSON.stringify(calls.commands) + JSON.stringify(calls.written)).not.toContain("vtok_SECRET");
    expect(calls.written).toContain("workspace/src/app.ts");
    expect(calls.stopped).toBe(1);
  });

  it("stops the sandbox when a write fails", async () => {
    const { sdk, calls } = fakeSdk();
    const failing: VercelSdk = { Sandbox: { async create(o) { const box = await sdk.Sandbox.create(o); return { ...box, writeFiles: async () => { throw new Error("write failed"); } }; } } };
    const provider = createVercelProvider({ token: "t", teamId: "a", projectId: "b", loadSdk: async () => failing });
    await expect(runInHostedSandbox({ provider, workspace: workspaceFixture(), command: "ls", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/write failed/);
    expect(calls.stopped).toBe(1);
  });
});
