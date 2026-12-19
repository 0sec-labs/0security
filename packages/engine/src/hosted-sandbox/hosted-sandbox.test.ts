import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitHostedSandbox, hostedSandboxConfigPath, loadHostedSandboxConfig, saveHostedSandboxConfig, type HostedSandboxConfig } from "./config.js";
import { createE2bProvider } from "./e2b.js";
import { createVercelProvider, type VercelSdk } from "./vercel.js";
import { BOXD_KEEPALIVE, boxdExecScript, createBoxdProvider, type BoxdOptions, type BoxdSdk } from "./boxd.js";
import { createHostedSandboxProvider } from "./provider.js";
import { runInHostedSandbox } from "./session.js";
import { collectHostedWorkspace, renderHostedManifest } from "./workspace.js";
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
    if (process.platform !== "win32") { // Windows has no POSIX modes, so a file cannot be made group-readable
      chmodSync(hostedSandboxConfigPath(home), 0o644);
      expect(() => loadHostedSandboxConfig(home)).toThrow(/private regular file/);
    }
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

describe("boxd adapter against a fake SDK", () => {
  const BOXD_KEY = "boxd-test-api-key-0123456789";
  interface FakeBoxd {
    sdk: BoxdSdk;
    clients: { apiKey: string; region?: string }[];
    created: Record<string, unknown>[];
    calls: string[];
    files: Map<string, Uint8Array>;
    commands: string[][];
    deleted: string[];
    stdout: (command: string) => Uint8Array[];
    stderr: Uint8Array[];
    exitCode: number;
    hang: boolean;
    failWriteAt?: number;
    failReady?: boolean;
    createDelayMs: number;
    deleteError?: Error;
    closed: number;
    /** What the fake server merges into the machine's allowlist, as a snapshot's own spec would. */
    extraEgress: string[];
    notIsolated: boolean;
    streamError?: Error;
    readyParams: unknown[];
    reads: { path: string; length: number }[];
    clientsClosed: number;
  }
  function fakeBoxd(): FakeBoxd {
    const f: FakeBoxd = {
      clients: [], created: [], calls: [], files: new Map(), commands: [], deleted: [], exitCode: 0, hang: false, createDelayMs: 0, closed: 0,
      extraEgress: [], notIsolated: false, readyParams: [], reads: [], clientsClosed: 0,
      stdout: () => [Buffer.from("hello from boxd\n")],
      // Keepalive markers, one split across two chunks, around the command's own stderr.
      stderr: [Buffer.concat([Buffer.from("wa"), BOXD_KEEPALIVE.subarray(0, 5)]), Buffer.concat([BOXD_KEEPALIVE.subarray(5), Buffer.from("rn\n"), BOXD_KEEPALIVE])],
      sdk: undefined as unknown as BoxdSdk,
    };
    let writes = 0;
    let made = 0;
    async function* chunks(list: Uint8Array[], until: Promise<void>): AsyncGenerator<Uint8Array> { for (const c of list) yield c; await until; }
    const machines = {
      async create(params: Record<string, unknown>) {
        f.created.push(params); f.calls.push("create");
        if (f.createDelayMs) await new Promise(r => setTimeout(r, f.createDelayMs));
        const spec = params.spec as { egress?: string[]; isolated?: boolean };
        const egress = [...(spec.egress ?? []), ...f.extraEgress];
        // As on the server: next to any other entry, "none" is dropped.
        return { id: `m-${++made}`, egressAllow: egress.length > 1 ? egress.filter(e => e !== "none") : egress, networking: { isolated: !!spec.isolated && !f.notIsolated } };
      },
      async waitUntilReady(id: string, params?: unknown) { f.calls.push(`ready:${id}`); f.readyParams.push(params); if (f.failReady) throw new Error("not ready in time"); },
      streamExec(id: string, params: { command: string[]; closeStdin: boolean }) {
        f.calls.push(`exec:${id}`); f.commands.push(params.command);
        expect(params.closeStdin).toBe(true);
        let close!: () => void;
        const closed = new Promise<void>(resolve => { close = resolve; });
        const done = f.hang ? closed : Promise.resolve();
        let wasClosed = false;
        const cancelled = closed.then(() => { if (wasClosed) throw Object.assign(new Error("Cancelled on client"), { name: "APIStatusError" }); });
        return {
          stdout: (async function* () { if (f.streamError) throw f.streamError; yield* chunks(f.stdout(params.command.join(" ")), done); if (wasClosed) await cancelled; })(),
          stderr: (async function* () { yield* chunks(f.stderr, done); if (wasClosed) await cancelled; })(),
          wait: async () => { if (f.streamError) { await closed; throw f.streamError; } await done; if (wasClosed) await cancelled; return f.exitCode; },
          close: () => { wasClosed = true; f.closed++; close(); },
        };
      },
      async delete(id: string) { f.calls.push(`delete:${id}`); if (f.deleteError) throw f.deleteError; f.deleted.push(id); },
      fs: {
        async write(id: string, path: string, data: Uint8Array) {
          f.calls.push(`write:${id}`);
          if (f.failWriteAt !== undefined && ++writes >= f.failWriteAt) throw new Error("write failed");
          f.files.set(path, data);
        },
        async read(_id: string, path: string, opts: { length: number }) {
          f.reads.push({ path, length: opts.length });
          const data = f.files.get(path);
          if (!data) throw Object.assign(new Error(`${path}: No such file or directory`), { name: "MachineFileNotFoundError", code: "ENOENT" });
          return data.subarray(0, opts.length);
        },
      },
    };
    f.sdk = { Boxd: class { machines = machines; constructor(options: { apiKey: string; region?: string }) { f.clients.push(options); } async close() { f.clientsClosed++; } } as unknown as BoxdSdk["Boxd"] };
    return f;
  }
  const boxd = (f: FakeBoxd, extra: Partial<BoxdOptions> = {}) => createBoxdProvider({ apiKey: BOXD_KEY, loadSdk: async () => f.sdk, ...extra });

  it("creates an isolated machine with egress none and the lifetime as its delete timer, waits until ready, uploads, runs and deletes it", async () => {
    const f = fakeBoxd();
    f.exitCode = 3;
    const result = await runInHostedSandbox({ provider: boxd(f, { org: "acme", region: "fra" }), workspace: workspaceFixture(), command: "npm test", lifetimeMs: 90_500, caps: { maxFileBytes: 1024 } });
    expect(result).toMatchObject({ exitCode: 3, stdout: "hello from boxd\n", stderr: "warn\n", timedOut: false, destroyed: true, uploadedFiles: 6 });
    expect(f.created[0]).toMatchObject({ org: "acme", deleteAfter: 91, spec: { version: 1, isolated: true, egress: ["none"] } });
    expect(f.created[0]!.name).toMatch(/^zero-sandbox-[0-9a-f]{12}$/);
    expect(f.created[0]).not.toHaveProperty("env");
    expect(f.created[0]).not.toHaveProperty("spec.env");
    expect(f.clients).toEqual([{ apiKey: BOXD_KEY, region: "fra" }]);
    expect([...f.files.keys()].sort()).toEqual(["/home/boxd/workspace/.env.example", "/home/boxd/workspace/.gitignore", "/home/boxd/workspace/README.md", "/home/boxd/workspace/pkg/.gitignore", "/home/boxd/workspace/pkg/kept.txt", "/home/boxd/workspace/src/app.ts"]);
    expect(f.commands[0]!.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(f.commands[0]![2]).toBe(boxdExecScript("npm test"));
    expect(f.calls.indexOf("ready:m-1")).toBeLessThan(f.calls.indexOf("write:m-1"));
    expect(f.readyParams[0]).toEqual({ timeout: 90_500 });
    expect(f.calls.at(-1)).toBe("delete:m-1");
    expect(f.deleted).toEqual(["m-1"]);
    expect(f.clientsClosed).toBe(1);
  });

  it("keeps the API key and model credentials out of the machine: not in the create call, commands or files", async () => {
    const f = fakeBoxd();
    process.env.OPENAI_API_KEY = MODEL_KEY;
    process.env.BOXD_API_KEY = BOXD_KEY;
    cleanup.push(() => { delete process.env.OPENAI_API_KEY; delete process.env.BOXD_API_KEY; });
    await runInHostedSandbox({ provider: boxd(f), workspace: workspaceFixture(), command: "env", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } });
    const sent = JSON.stringify(f.created) + JSON.stringify(f.commands) + [...f.files.values()].map(b => Buffer.from(b).toString("latin1")).join("");
    expect(sent).not.toContain(BOXD_KEY);
    expect(sent).not.toContain(MODEL_KEY);
  });

  it("starts from a snapshot when one is configured, and adds the caller's name prefix and labels", async () => {
    const f = fakeBoxd();
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    await runInHostedSandbox({ provider: boxd(f, { snapshot: "node-toolchain", namePrefix: "ci-" }), workspace: dir, command: "true", lifetimeMs: 600_000 });
    expect(f.created[0]).toMatchObject({ name: expect.stringMatching(/^ci-[0-9a-f]{12}$/), fromSnapshot: "node-toolchain", spec: { isolated: true, egress: ["none"], labels: { "created-by": "0security-hosted-sandbox" } } });
    expect(f.created[0]).not.toHaveProperty("spec.base");
    expect(f.readyParams[0]).toEqual({ timeout: 120_000 });
    expect(f.created[0]).not.toHaveProperty("org");
  });

  it("refuses and deletes a machine that boxd returns with allowed hosts or without isolation, before any upload", async () => {
    const f = fakeBoxd();
    f.extraEgress = ["registry.npmjs.org"];
    await expect(runInHostedSandbox({ provider: boxd(f, { snapshot: "with-egress" }), workspace: workspaceFixture(), command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/without the isolation and the empty egress allowlist/);
    f.extraEgress = [];
    f.notIsolated = true;
    await expect(runInHostedSandbox({ provider: boxd(f), workspace: workspaceFixture(), command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/without the isolation/);
    expect(f.deleted).toEqual(["m-1", "m-2"]);
    expect(f.files.size).toBe(0);
    expect(f.commands).toHaveLength(0);
  });

  it("closes the command when its stream fails, and reports the failure", async () => {
    const f = fakeBoxd();
    f.streamError = new Error("stream reset");
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    await expect(runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "true", lifetimeMs: 60_000 })).rejects.toThrow(/stream reset/);
    expect(f.closed).toBe(1);
    expect(f.deleted).toEqual(["m-1"]);
  });

  it.skipIf(process.platform === "win32")("runs the command in a subshell next to a stderr keepalive that ends with it", () => {
    const script = boxdExecScript("sleep 2.5; echo out; echo err >&2; exit 5", 1).split("\n").slice(1).join("\n");
    const started = Date.now();
    const ran = spawnSync("bash", ["-c", script], { encoding: "buffer", timeout: 20_000 });
    expect(ran.status).toBe(5);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ran.stdout.toString()).toBe("out\n");
    const text = ran.stderr.toString("latin1");
    const marker = BOXD_KEEPALIVE.toString("latin1");
    expect(text.split(marker).length - 1).toBeGreaterThanOrEqual(2);
    expect(text.split(marker).join("")).toBe("err\n");
    expect(boxdExecScript("true").split("\n")[0]).toBe("mkdir -p /home/boxd/workspace && cd /home/boxd/workspace || exit 1");
  });

  it("keeps NUL bytes of the command's own stderr and removes only the keepalive markers", async () => {
    const f = fakeBoxd();
    const binary = Buffer.from([0x00, 0x01, 0x00, 0xff, 0x0a]);
    f.stderr = [Buffer.concat([binary, BOXD_KEEPALIVE.subarray(0, 1)]), Buffer.concat([BOXD_KEEPALIVE.subarray(1), Buffer.from("end\0"), BOXD_KEEPALIVE.subarray(0, 3)])];
    const result = await runInHostedSandbox({ provider: boxd(f), workspace: workspaceFixture(), command: "true", lifetimeMs: 60_000 });
    expect(result.stderr).toBe(Buffer.concat([binary, Buffer.from("end\0"), BOXD_KEEPALIVE.subarray(0, 3)]).toString("utf8"));
  });

  it("names machines the way boxd accepts them: a lowercase letter first", () => {
    const f = fakeBoxd();
    for (const prefix of ["0security-", "Upper-", "-x", "a b", ""]) expect(() => boxd(f, { namePrefix: prefix })).toThrow(/name prefix must start with a lowercase letter/);
    expect(() => boxd(f, { namePrefix: "t-0security-" })).not.toThrow();
  });

  it("deletes the machine when an upload fails, and when it never becomes ready", async () => {
    const f = fakeBoxd();
    f.failWriteAt = 2;
    await expect(runInHostedSandbox({ provider: boxd(f), workspace: workspaceFixture(), command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/write failed/);
    expect(f.deleted).toEqual(["m-1"]);
    f.failWriteAt = undefined;
    f.failReady = true;
    await expect(runInHostedSandbox({ provider: boxd(f), workspace: workspaceFixture(), command: "true", lifetimeMs: 60_000, caps: { maxFileBytes: 1024 } })).rejects.toThrow(/not ready/);
    expect(f.deleted).toEqual(["m-1", "m-2"]);
    expect(f.commands).toHaveLength(0);
  });

  it("ends a command at its timeout by closing the stream, reports exit code 124, and keeps the output read until then", async () => {
    const f = fakeBoxd();
    f.hang = true;
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const started = Date.now();
    const result = await runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "sleep 999", lifetimeMs: 60_000, commandTimeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ timedOut: true, exitCode: 124, destroyed: true, stdout: "hello from boxd\n", stderr: "warn\n" });
    expect(f.closed).toBe(1);
  });

  it("closes the command and deletes the machine when the caller aborts, and deletes a machine whose create finished after the abort", async () => {
    const f = fakeBoxd();
    f.hang = true;
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const abort = new AbortController();
    const run = runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "sleep 999", lifetimeMs: 60_000, signal: abort.signal });
    setTimeout(() => abort.abort(), 200);
    await expect(run).rejects.toThrow(/cancelled/);
    expect(f.closed).toBe(1);
    expect(f.deleted).toEqual(["m-1"]);

    f.createDelayMs = 300;
    const early = new AbortController();
    const pending = runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "true", lifetimeMs: 60_000, signal: early.signal });
    setTimeout(() => early.abort(), 50);
    await expect(pending).rejects.toThrow(/cancelled/);
    await new Promise(r => setTimeout(r, 400));
    expect(f.deleted).toEqual(["m-1", "m-2"]);
    expect(f.commands).toHaveLength(1);
  });

  it("enforces the lifetime cap locally: the run ends and the machine is deleted", async () => {
    const f = fakeBoxd();
    f.hang = true;
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const started = Date.now();
    // Without a command timeout, the command is given what remains of the lifetime, so the command timer and the lifetime
    // timer fall due at the same moment. Either may fire first (a loaded runner decides), so either outcome is the cap
    // being enforced: a cancellation, or a result marked timed out. The E2B test above accepts the same two.
    const outcome = await runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "sleep 999", lifetimeMs: 1500 }).then(r => r, e => e as Error);
    if (outcome instanceof Error) expect(outcome.message).toMatch(/cancelled/);
    else expect(outcome).toMatchObject({ timedOut: true, exitCode: 124 });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(f.created[0]!.deleteAfter).toBe(2);
    expect(f.closed).toBe(1);
    expect(f.deleted).toEqual(["m-1"]);
  });

  it("keeps output bounded while the stream is read, and still returns the exit code", async () => {
    const f = fakeBoxd();
    f.exitCode = 3;
    f.stdout = () => Array.from({ length: 40 }, () => Buffer.alloc(1024 * 1024, 97));
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const result = await runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "yes", lifetimeMs: 60_000 });
    expect(result.stdout.length).toBe(1024 * 1024);
    expect(result.outputTruncated).toBe(true);
    expect(result.exitCode).toBe(3);
  });

  it("reads a file back, returns undefined for a missing one, and refuses one over the cap without reading all of it", async () => {
    const f = fakeBoxd();
    const sandbox = await boxd(f).create({ lifetimeMs: 60_000 });
    await sandbox.writeFile("out/report.txt", Buffer.from("0123456789"));
    expect(Buffer.from((await sandbox.readFile("out/report.txt", 10))!).toString()).toBe("0123456789");
    expect(await sandbox.readFile("missing.txt", 10)).toBeUndefined();
    await expect(sandbox.readFile("out/report.txt", 4)).rejects.toThrow(/over the 4 byte read cap/);
    expect(f.reads.at(-1)).toEqual({ path: "/home/boxd/workspace/out/report.txt", length: 5 });
    await expect(sandbox.writeFile("../escape", Buffer.from("x"))).rejects.toThrow(/Refusing the sandbox path/);
    await sandbox.destroy();
    await sandbox.destroy();
    expect(f.deleted).toEqual(["m-1"]);
  });

  it("treats an already deleted machine as deleted, and reports any other delete failure", async () => {
    const f = fakeBoxd();
    f.deleteError = Object.assign(new Error("VM not found"), { name: "NotFoundError" });
    await expect((await boxd(f).create({ lifetimeMs: 60_000 })).destroy()).resolves.toBeUndefined();
    f.deleteError = new Error("unavailable");
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const result = await runInHostedSandbox({ provider: boxd(f), workspace: dir, command: "true", lifetimeMs: 60_000 });
    expect(result.destroyed).toBe(false);
    expect(result.destroyError).toMatch(/did not confirm that machine m-2 was deleted/);
  });

  it("is selected by the operator configuration, takes the org and region from the environment and the image as a snapshot", async () => {
    const f = fakeBoxd();
    const admission = { config: { schemaVersion: 1 as const, provider: "boxd" as const, apiKeyEnv: "BOXD_API_KEY", lifetimeMs: 60_000, image: "node-toolchain" }, apiKey: BOXD_KEY };
    const provider = createHostedSandboxProvider(admission, { BOXD_ORG: " acme ", BOXD_REGION: "fra" }, undefined, async () => f.sdk);
    expect(provider.id).toBe("boxd");
    await (await provider.create({ lifetimeMs: 60_000 })).destroy();
    expect(f.clients).toEqual([{ apiKey: BOXD_KEY, region: "fra" }]);
    expect(f.created[0]).toMatchObject({ org: "acme", fromSnapshot: "node-toolchain" });
    await (await createHostedSandboxProvider({ ...admission, config: { ...admission.config, image: undefined } }, {}, undefined, async () => f.sdk).create({ lifetimeMs: 60_000 })).destroy();
    expect(f.clients[1]).toEqual({ apiKey: BOXD_KEY });
    expect(f.created[1]).not.toHaveProperty("org");
    expect(f.created[1]).not.toHaveProperty("fromSnapshot");
  });
});

describe("bounded work on an untrusted workspace", () => {
  it("refuses a tree with huge numbers of excluded, ignored and skipped entries, and does not enter excluded folders", async () => {
    const dir = temp();
    mkdirSync(join(dir, "node_modules"));
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, "node_modules", `f${i}`), "x");
    for (let i = 0; i < 300; i++) symlinkSync("/etc/hosts", join(dir, `l${i}`));
    await expect(collectHostedWorkspace(dir, { maxEntries: 200 })).rejects.toThrow(/too large to scan safely.*entries/);
    // Entries inside an excluded folder are never examined: 300 links plus the folder itself, and not the 300 inside.
    const ok = await collectHostedWorkspace(dir, { maxEntries: 400 });
    expect(ok.skippedTotal).toBe(301);
  });

  it("refuses deep nesting and too many folders", async () => {
    const dir = temp();
    let path = dir;
    for (let i = 0; i < 12; i++) { path = join(path, `d${i}`); mkdirSync(path); }
    await expect(collectHostedWorkspace(dir, { maxDepth: 5 })).rejects.toThrow(/deeper than 5/);
    const wide = temp();
    for (let i = 0; i < 30; i++) mkdirSync(join(wide, `w${i}`));
    await expect(collectHostedWorkspace(wide, { maxDirectories: 10 })).rejects.toThrow(/more than 10 folders/);
  });

  it("refuses when the bytes examined, including files that are skipped, pass the scan cap", async () => {
    const dir = temp();
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `big${i}.bin`), Buffer.alloc(3000));
    await expect(collectHostedWorkspace(dir, { maxFileBytes: 1000, maxScanBytes: 7000 })).rejects.toThrow(/bytes of files examined/);
  });

  it("caps the skipped list in memory, keeps the total, and says so in the manifest text", async () => {
    const dir = temp();
    for (let i = 0; i < 500; i++) symlinkSync("/etc/hosts", join(dir, `l${i}`));
    const manifest = await collectHostedWorkspace(dir, { maxSkippedListed: 10 });
    expect(manifest.skipped).toHaveLength(10);
    expect(manifest.skippedTotal).toBe(500);
    expect(renderHostedManifest(manifest, "e2b")).toMatch(/490 more skipped entries/);
  });

  it("fails closed on every .gitignore problem: size, rule count, overlong rule, binary, invalid UTF-8, unreadable, not a file", async () => {
    const make = (content: Buffer | string): string => { const d = temp(); writeFileSync(join(d, ".env"), "SECRET=1"); writeFileSync(join(d, "a.txt"), "a"); writeFileSync(join(d, ".gitignore"), content); return d; };
    await expect(collectHostedWorkspace(make("a\n".repeat(40_000)))).rejects.toThrow(/\.gitignore is over 65536 bytes/);
    await expect(collectHostedWorkspace(make(Array.from({ length: 2500 }, (_, i) => `r${i}`).join("\n")))).rejects.toThrow(/past 2000/);
    await expect(collectHostedWorkspace(make(`ok\n${"x".repeat(600)}\nlater\n`))).rejects.toThrow(/line 2 is over 500 characters/);
    await expect(collectHostedWorkspace(make(Buffer.from([0x61, 0x00, 0x62])))).rejects.toThrow(/not text/);
    await expect(collectHostedWorkspace(make(Buffer.from([0xff, 0xfe, 0x41])))).rejects.toThrow(/not valid UTF-8/);
    const unreadable = make("a");
    chmodSync(join(unreadable, ".gitignore"), 0o000);
    if (process.platform !== "win32" && process.getuid?.() !== 0) await expect(collectHostedWorkspace(unreadable)).rejects.toThrow(/cannot be read/);
    const directory = temp();
    mkdirSync(join(directory, ".gitignore"));
    await expect(collectHostedWorkspace(directory)).rejects.toThrow(/not a regular file/);
    const link = temp();
    symlinkSync("/etc/hosts", join(link, ".gitignore"));
    await expect(collectHostedWorkspace(link)).rejects.toThrow(/not a regular file/);
  });

  it("applies the built-in exclusions independently of .gitignore: negations and a huge file never widen the upload", async () => {
    const dir = workspaceFixture();
    writeFileSync(join(dir, ".gitignore"), "!.env\n!deploy.pem\n!.git\n!node_modules\n!.0\n*.log\n");
    mkdirSync(join(dir, ".0"));
    writeFileSync(join(dir, ".0/hosted-sandbox.json"), "{}");
    const manifest = await collectHostedWorkspace(dir, { maxFileBytes: 1024 });
    const paths = manifest.files.map(f => f.path);
    for (const never of [".env", "deploy.pem", ".git/config", "node_modules/x/index.js", ".0/hosted-sandbox.json"]) expect(paths).not.toContain(never);
    expect(paths).toContain("src/app.ts");
    // A .gitignore over its limit refuses outright; the secrets file is never uploaded in either case.
    writeFileSync(join(dir, ".gitignore"), "a\n".repeat(40_000));
    await expect(collectHostedWorkspace(dir)).rejects.toThrow(/over 65536/);
  });

  it("refuses when a cap is hit mid-walk and never returns what was collected so far", async () => {
    const dir = temp();
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "z"));
    writeFileSync(join(dir, "a/one.txt"), "1");
    for (let i = 0; i < 30; i++) writeFileSync(join(dir, "z", `f${i}.txt`), "x");
    writeFileSync(join(dir, "z/.gitignore"), "f1*\n");
    const s = await server();
    let shown = false;
    await expect(runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "true", lifetimeMs: 60_000, caps: { maxEntries: 10 }, onManifest: () => { shown = true; } })).rejects.toThrow(/entries examined/);
    expect(shown).toBe(false);
    expect(s.requests).toHaveLength(0);
  });

  it("keeps E2B output bounded while a large stream is read, and still returns the exit code", async () => {
    const s = await server();
    s.outputBytes = 40 * 1024 * 1024;
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const started = Date.now();
    const result = await runInHostedSandbox({ provider: e2b(s), workspace: dir, command: "yes", lifetimeMs: 60_000 });
    expect(result.stdout.length).toBeLessThanOrEqual(1024 * 1024);
    expect(result.outputTruncated).toBe(true);
    expect(result.exitCode).toBe(3);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("keeps Vercel output bounded: the adapter reads through capped writables and never asks for the whole output", async () => {
    let asked = false;
    const sdk: VercelSdk = { Sandbox: { async create() { return {
      name: "v",
      async runCommand(p) {
        if (p.cmd === "bash") { const chunk = Buffer.alloc(1024 * 1024, 97); for (let i = 0; i < 64; i++) p.stdout?.write(chunk); }
        return { exitCode: 0, stdout: async () => { asked = true; return ""; }, stderr: async () => { asked = true; return ""; } };
      },
      async writeFiles() {}, async readFileToBuffer() { return null; }, async stop() {},
    }; } } };
    const dir = temp();
    writeFileSync(join(dir, "a.txt"), "a");
    const result = await runInHostedSandbox({ provider: createVercelProvider({ token: "t", teamId: "a", projectId: "b", loadSdk: async () => sdk }), workspace: dir, command: "yes", lifetimeMs: 60_000 });
    expect(result.stdout.length).toBe(1024 * 1024);
    expect(result.outputTruncated).toBe(true);
    expect(asked).toBe(false);
  });
});
