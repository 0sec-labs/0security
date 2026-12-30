import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { fetchLatestTag, performAutoUpdate, resolveUpdatePolicy } from "./update-check.js";
import { BUNDLE_UPDATE_HINT, defaultInstallDir, detectInstallKind, isBundleInstall, isNpmStyleInstall } from "./install-origin.js";
import { readUpdateStatus } from "../web/update-status.js";
import { UpdateManager } from "../web/update-manager.js";
import { restartCommand } from "../web/self-restart.js";

/** A local stand-in for GitHub: no network. Routes map a path to [status, headers, body]. */
type Route = [number, Record<string, string>, string | Buffer];
let server: Server;
let base: string;
let hits: string[];
let routes: Record<string, Route>;

beforeEach(async () => {
  hits = [];
  routes = {};
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const route = routes[req.url ?? ""] ?? [404, {}, "not found"];
    res.writeHead(route[0], route[1]);
    res.end(route[2]);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

describe("latest release resolution", () => {
  const sources = () => [
    { url: `${base}/api/new`, kind: "api" as const },
    { url: `${base}/web/latest`, kind: "redirect" as const },
    { url: `${base}/api/id`, kind: "api" as const },
  ];
  const json = (body: unknown): Route => [200, { "content-type": "application/json" }, JSON.stringify(body)];

  it("reads the tag from the API", async () => {
    routes["/api/new"] = json({ tag_name: "v1.2.3" });
    expect(await fetchLatestTag(sources(), 2000)).toBe("v1.2.3");
    expect(hits).toEqual(["/api/new"]);
  });

  it("falls back to the web redirect when the API is rate limited (403)", async () => {
    routes["/api/new"] = [403, {}, '{"message":"API rate limit exceeded"}'];
    routes["/web/latest"] = [302, { location: "https://github.com/x/y/releases/tag/v1.4.0" }, ""];
    expect(await fetchLatestTag(sources(), 2000)).toBe("v1.4.0");
  });

  it("falls back to the repository id URL after a rename breaks the slug (404) and the redirect", async () => {
    routes["/api/id"] = json({ tag_name: "v2.0.0" });
    expect(await fetchLatestTag(sources(), 2000)).toBe("v2.0.0");
    expect(hits).toEqual(["/api/new", "/web/latest", "/api/id"]);
  });

  it("ignores prereleases, drafts and malformed tags, and returns null without throwing", async () => {
    routes["/api/new"] = json({ tag_name: "v9.0.0", prerelease: true });
    routes["/web/latest"] = [302, { location: "https://github.com/x/y/releases/tag/v9.0.0-rc.1" }, ""];
    routes["/api/id"] = json({ tag_name: "latest;rm -rf" });
    expect(await fetchLatestTag(sources(), 2000)).toBeNull();
  });

  it("returns null quickly when the server hangs or is unreachable", async () => {
    const started = Date.now();
    expect(await fetchLatestTag([{ url: "http://127.0.0.1:1/none", kind: "api" }], 300)).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("install origin", () => {
  it("recognises npm-style installs without any network", () => {
    expect(isNpmStyleInstall({ argv1: "/usr/local/lib/node_modules/0sec-cli/dist/index.js", execPath: "/usr/bin/node" })).toBe(true);
    expect(isNpmStyleInstall({ argv1: "C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\0sec-cli\\index.js", execPath: "C:\\node.exe" })).toBe(true);
    expect(isNpmStyleInstall({ argv1: "/$bunfs/root/0", execPath: "/home/a/.0/bin/0" })).toBe(false);
  });

  it("updates in place next to a writable standalone binary, else uses the installer default", () => {
    const yes = () => true;
    expect(defaultInstallDir({ execPath: "/usr/local/bin/0" }, yes)).toBe("/usr/local/bin");
    expect(defaultInstallDir({ execPath: "/usr/local/bin/0" }, () => false)).toBeUndefined();
    expect(defaultInstallDir({ execPath: "/usr/bin/node", argv1: "/src/index.js" }, yes)).toBeUndefined();
    expect(defaultInstallDir({ execPath: "/x/node_modules/.bin/0" }, yes)).toBeUndefined();
  });

  it("accepts the 0security name and resolves symlinks to the real file's folder", () => {
    const yes = () => true;
    expect(defaultInstallDir({ execPath: "/usr/local/bin/0security" }, yes)).toBe("/usr/local/bin");
    const dir = mkdtempSync(join(tmpdir(), "0-origin-"));
    try {
      mkdirSync(join(dir, "real")); mkdirSync(join(dir, "path"));
      writeFileSync(join(dir, "real", "0security"), "x");
      symlinkSync(join(dir, "real", "0security"), join(dir, "path", "0"));
      const real = join(dir, "real");
      // Started through a symlink in another folder: the update lands next to the real file.
      expect(defaultInstallDir({ execPath: join(dir, "path", "0") }, yes)).toBe(realpathSync(real));
      expect(detectInstallKind({ execPath: join(dir, "path", "0"), argv1: "/$bunfs/root/0security", inContainer: () => false, writable: yes, platform: "linux" }))
        .toMatchObject({ kind: "binary", managed: true, dir: realpathSync(real) });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

const installer = join(import.meta.dirname, "../../../../install.sh");
/** install.sh needs a host it supports (it runs the npm package on this Node.js) and the real npm. */
const supported = (process.platform === "darwin" || process.platform === "linux") && existsSync(installer);

/** A real `0security` npm tarball whose bin/0.js prints `<label> <args>`. */
function npmTarball(work: string, label: string): Buffer {
  const src = mkdtempSync(join(work, "tarball-"));
  mkdirSync(join(src, "package", "bin"), { recursive: true });
  writeFileSync(join(src, "package", "package.json"), JSON.stringify({ name: "0security", version: "9.9.9", type: "module", bin: { "0security": "bin/0.js" } }));
  writeFileSync(join(src, "package", "bin", "0.js"), `console.log(["${label}", ...process.argv.slice(2)].join(" "));\n`);
  execFileSync("tar", ["-czf", join(src, "0security.tgz"), "-C", src, "package"]);
  return readFileSync(join(src, "0security.tgz"));
}
/** The environment install.sh runs in: real node and npm, no network needed for a package without dependencies. */
const installEnv = (dir: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, SHELL: "/bin/sh", TMPDIR: dir, INSTALL_FOXGUARD: "0",
  npm_config_cache: join(dir, ".npm-cache"), npm_config_update_notifier: "false", npm_config_offline: "true",
});

describe.skipIf(!supported)("install.sh swap against a fake release server", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-install-contract-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Async: the fake release server lives in this process, so a blocking spawn would deadlock it. */
  function install(): Promise<{ status: number; stderr: string }> {
    return new Promise(resolve => execFile("sh", [installer], {
      encoding: "utf8",
      env: { ...installEnv(dir), INSTALL_DIR: join(dir, "bin"), RELEASE_BASE_URL: `${base}/releases/download/v9.9.9` },
    }, (error, _stdout, stderr) => resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stderr })));
  }
  function publish(body: Buffer, checksum = createHash("sha256").update(body).digest("hex")) {
    routes["/releases/download/v9.9.9/checksums.txt"] = [200, {}, `${checksum}  0security.tgz\n`];
    routes["/releases/download/v9.9.9/0security.tgz"] = [200, {}, body];
  }

  it("installs the verified package, writes an executable 0security wrapper and keeps 0 a symlink to it through an update", async () => {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    // An older standalone install: a plain 0.
    writeFileSync(join(bin, "0"), "#!/bin/sh\necho old\n", { mode: 0o755 });
    publish(npmTarball(dir, "v1"));
    const first = await install();
    expect(first.status, first.stderr).toBe(0);
    expect(lstatSync(join(bin, "0")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(bin, "0"))).toBe("0security");
    expect(statSync(join(bin, "0security")).mode & 0o777).toBe(0o755);
    expect(execFileSync(join(bin, "0"), ["a"], { encoding: "utf8" })).toBe("v1 a\n");
    publish(npmTarball(dir, "v2"));
    const second = await install();
    expect(second.status, second.stderr).toBe(0);
    expect(lstatSync(join(bin, "0")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(bin, "0security")).isFile()).toBe(true);
    expect(execFileSync(join(bin, "0"), { encoding: "utf8" })).toBe("v2\n");
    expect(execFileSync(join(bin, "0security"), { encoding: "utf8" })).toBe("v2\n");
  });

  it("refuses a checksum mismatch and leaves the old install untouched", async () => {
    const target = join(dir, "bin", "0");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(target, "old");
    publish(Buffer.from("tampered"), "0".repeat(64));
    const result = await install();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("checksum mismatch");
    expect(readFileSync(target, "utf8")).toBe("old");
  });

  it("fails clearly when the release has neither the npm package nor an installer", async () => {
    routes["/releases/download/v9.9.9/checksums.txt"] = [200, {}, `${"a".repeat(64)}  other-asset\n`];
    const result = await install();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no entry");
  });
});

describe("install kind", () => {
  const no = () => false;
  const yes = () => true;
  it("treats an install-script install as managed in its folder, wherever its package lives", () => {
    const env = { ZERO_INSTALL_METHOD: "script", ZERO_INSTALL_DIR: "/home/a/.0/bin" };
    const argv1 = "/home/a/.0/bin/.0security/lib/node_modules/0security/bin/0.js";
    expect(isNpmStyleInstall({ argv1, execPath: "/usr/bin/node", env })).toBe(false);
    expect(defaultInstallDir({ argv1, execPath: "/usr/bin/node", env }, yes)).toBe("/home/a/.0/bin");
    expect(detectInstallKind({ argv1, execPath: "/usr/bin/node", env, inContainer: no, writable: yes, platform: "linux" })).toEqual({ kind: "binary", managed: true, dir: "/home/a/.0/bin" });
    expect(detectInstallKind({ argv1, execPath: "/usr/bin/node", env, inContainer: no, writable: no, platform: "linux" })).toMatchObject({ kind: "binary", managed: false, instruction: "0security config doctor upgrade" });
    // Without the wrapper's variables the same path is an npm install.
    expect(detectInstallKind({ argv1, execPath: "/usr/bin/node", env: {}, inContainer: no, writable: yes, platform: "linux" })).toMatchObject({ kind: "npm", managed: false });
    const actionEnv = { ZERO_INSTALL_METHOD: "action", ZERO_INSTALL_DIR: "/home/a/.0/bin" };
    expect(isNpmStyleInstall({ argv1, execPath: "/usr/bin/node", env: actionEnv })).toBe(false);
    expect(detectInstallKind({ argv1, execPath: "/usr/bin/node", env: actionEnv, inContainer: no, writable: yes, platform: "linux" })).toEqual({ kind: "binary", managed: true, dir: "/home/a/.0/bin" });
  });
  it("never self-updates an offline bundle install, even in a writable folder or a container, and says to build a newer bundle", () => {
    const env = { ZERO_INSTALL_METHOD: "bundle", ZERO_INSTALL_DIR: "/home/a/.0/bin" };
    const argv1 = "/home/a/.0/bin/.0security/lib/node_modules/0security/bin/0.js";
    expect(isBundleInstall(env)).toBe(true);
    expect(isBundleInstall({ ZERO_INSTALL_METHOD: "script" })).toBe(false);
    // Its package lives under node_modules, but it is not an npm install: npm cannot reach a registry there.
    expect(isNpmStyleInstall({ argv1, execPath: "/usr/bin/node", env })).toBe(false);
    expect(defaultInstallDir({ argv1, execPath: "/usr/bin/node", env }, yes)).toBeUndefined();
    for (const inContainer of [no, yes]) {
      expect(detectInstallKind({ argv1, execPath: "/usr/bin/node", env, inContainer, writable: yes, platform: "linux" }))
        .toEqual({ kind: "bundle", managed: false, instruction: BUNDLE_UPDATE_HINT });
    }
    expect(BUNDLE_UPDATE_HINT).toContain("build-bundle.sh");
    expect(BUNDLE_UPDATE_HINT).not.toContain("install.sh again");
  });
  it("refuses to run install.sh for an offline bundle install, without any network", async () => {
    const saved = process.env["ZERO_INSTALL_METHOD"];
    process.env["ZERO_INSTALL_METHOD"] = "bundle";
    try {
      const result = await performAutoUpdate({ version: "v9.9.9", quiet: true });
      // Windows refuses every automatic install before it looks at the install kind.
      expect(result).toMatchObject({ success: false, installed: false, error: process.platform === "win32" ? expect.stringMatching(/unavailable on Windows/) : BUNDLE_UPDATE_HINT });
      expect(hits).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env["ZERO_INSTALL_METHOD"]; else process.env["ZERO_INSTALL_METHOD"] = saved;
    }
  });
  it("never offers the console's Update and restart to a bundle install, and passes its instruction on", () => {
    const install = { kind: "bundle" as const, managed: false, instruction: BUNDLE_UPDATE_HINT };
    const status = readUpdateStatus({ current: "1.0.0", policy: "notify", env: {}, install, staged: "v1.1.0", restartable: true });
    expect(status).toMatchObject({ available: true, canApply: false, install: { kind: "bundle", managed: false, instruction: BUNDLE_UPDATE_HINT } });
  });
  it("treats only a standalone binary in a writable folder as managed", () => {
    expect(detectInstallKind({ execPath: "/usr/local/bin/0", argv1: "/$bunfs/root/0", inContainer: no, writable: yes, platform: "darwin" }))
      .toEqual({ kind: "binary", managed: true, dir: "/usr/local/bin" });
    expect(detectInstallKind({ execPath: "/usr/local/bin/0", argv1: "/$bunfs/root/0", inContainer: no, writable: no, platform: "linux" }))
      .toMatchObject({ kind: "binary", managed: false, instruction: "0security config doctor upgrade" });
    expect(detectInstallKind({ execPath: "/c/0/0.exe", argv1: "B:/~BUN/root/0", inContainer: no, writable: yes, platform: "win32" })).toMatchObject({ kind: "binary", managed: false, instruction: expect.stringContaining("npm install -g https://github.com/0sec-labs/0security/releases/latest/download/0security.tgz") });
  });
  it("never self-updates Docker, npm or a source checkout, and says what to run instead", () => {
    expect(detectInstallKind({ execPath: "/usr/local/bin/0", argv1: "/$bunfs/root/0", inContainer: yes, writable: yes })).toEqual({ kind: "docker", managed: false, instruction: "docker pull ghcr.io/0sec-labs/0security:latest" });
    expect(detectInstallKind({ execPath: "/usr/bin/node", argv1: "/usr/lib/node_modules/0sec-cli/dist/index.js", inContainer: no })).toMatchObject({ kind: "npm", managed: false });
    expect(detectInstallKind({ execPath: "/usr/bin/node", argv1: "/work/0/packages/cli/dist/index.js", inContainer: no, writable: yes })).toEqual({ kind: "source", managed: false, instruction: "git pull" });
    expect(detectInstallKind({ execPath: "/Users/a/.bun/bin/bun", argv1: "/work/0/src/index.ts", inContainer: no, writable: yes })).toMatchObject({ kind: "source", managed: false });
  });
});

describe("update policy default", () => {
  let home: string;
  let previous: string | undefined;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "0-policy-")); previous = process.env["HOME"]; process.env["HOME"] = home; });
  afterEach(() => { process.env["HOME"] = previous; rmSync(home, { recursive: true, force: true }); });
  const writeGlobal = (value: unknown) => { mkdirSync(join(home, ".0"), { recursive: true }); writeFileSync(join(home, ".0", "tui-settings.json"), JSON.stringify(value)); };

  it("is automatic for an install that never chose, including one with an unrelated saved settings file", () => {
    expect(resolveUpdatePolicy()).toBe("automatic");
    writeGlobal({ density: "compact" });
    expect(resolveUpdatePolicy()).toBe("automatic");
  });
  it("keeps an explicit choice", () => {
    for (const choice of ["off", "notify", "automatic"] as const) {
      writeGlobal({ updatePolicy: choice });
      expect(resolveUpdatePolicy()).toBe(choice);
    }
  });
});

describe.skipIf(!supported)("self-update through the web update manager (fake release server, no network)", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const keys = ["HOME", "SHELL", "PATH", "ZERO_UPDATE_ORIGIN", "INSTALL_FOXGUARD", "TMPDIR", "npm_config_cache", "npm_config_update_notifier", "npm_config_offline"];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "0-self-update-"));
    for (const key of keys) saved[key] = process.env[key];
    Object.assign(process.env, installEnv(dir), { HOME: join(dir, "home"), ZERO_UPDATE_ORIGIN: base });
    mkdirSync(join(dir, "home", ".0"), { recursive: true });
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
  });

  function publish(body: Buffer, checksum = createHash("sha256").update(body).digest("hex")) {
    routes["/latest"] = [200, { "content-type": "application/json" }, JSON.stringify({ tag_name: "v9.9.9" })];
    routes["/install.sh"] = [200, {}, readFileSync(installer)];
    routes["/releases/download/v9.9.9/checksums.txt"] = [200, {}, `${checksum}  0security.tgz\n`];
    routes["/releases/download/v9.9.9/0security.tgz"] = [200, {}, body];
  }
  function installedBinary(): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const target = join(bin, "0security");
    writeFileSync(target, "#!/bin/sh\necho old\n");
    chmodSync(target, 0o755);
    return target;
  }

  it("downloads, verifies and swaps in the install's folder, then the restart command runs the new program", async () => {
    const target = installedBinary();
    publish(npmTarball(dir, "new"));
    const restarts: Array<{ version: string; supervised: boolean }> = [];
    const manager = new UpdateManager({
      current: "0.0.1", serverMode: false, install: { kind: "binary", managed: true, dir: join(dir, "bin") }, supervised: false, env: {}, restartDelayMs: 0,
      threadCount: () => 0, policy: () => "automatic", restart: info => { restarts.push(info); },
      fetchLatest: () => fetchLatestTag(),
    });
    await manager.tick();                                   // background: finds 9.9.9 and installs it, nothing restarts yet
    expect(manager.status()).toMatchObject({ phase: "staged", latest: "9.9.9" });
    expect(execFileSync(target, { encoding: "utf8" })).toBe("new\n");
    const result = await manager.apply();
    expect(result).toEqual({ restarting: true, version: "9.9.9", supervised: false });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(restarts).toEqual([{ version: "9.9.9", supervised: false }]);
    // The running program is Node.js with the package's bin/0.js; after the swap the same path is the new package.
    const entry = join(dir, "bin", ".0security", "lib", "node_modules", "0security", "bin", "0.js");
    const command = restartCommand({ execPath: process.execPath, argv: [process.execPath, entry, "web", "--port", "0", "--db-path", "/d/x.db"], compiled: false, port: 48123 });
    expect(execFileSync(command.command, command.args, { encoding: "utf8" })).toBe("new web --db-path /d/x.db --port 48123 --no-open\n");
  });

  it("leaves the old program untouched when the checksum does not match", async () => {
    const target = installedBinary();
    publish(Buffer.from("tampered"), "0".repeat(64));
    const result = await performAutoUpdate({ version: "v9.9.9", installDir: join(dir, "bin"), quiet: true });
    expect(result.success).toBe(false);
    expect(readFileSync(target, "utf8")).toContain("old");
    const manager = new UpdateManager({
      current: "0.0.1", serverMode: false, install: { kind: "binary", managed: true, dir: join(dir, "bin") }, supervised: false, env: {}, restartDelayMs: 0,
      threadCount: () => 0, policy: () => "automatic", restart: () => { throw new Error("must not restart"); },
    });
    writeFileSync(join(dir, "home", ".0", "last-update-check"), JSON.stringify({ lastCheckedAt: new Date().toISOString(), latestVersion: "v9.9.9" }));
    await expect(manager.apply()).rejects.toMatchObject({ status: 502, code: "install_failed" });
    expect(readFileSync(target, "utf8")).toContain("old");
  });
});
