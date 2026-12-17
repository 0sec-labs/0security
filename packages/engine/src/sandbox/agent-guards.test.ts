import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentSandboxAvailable, findSecrets, homeToolchains, newDenyTag, planAgentSandbox } from "./agent.js";
import { detectSandbox, type SandboxStatus } from "./backend.js";
import { startConnectProxy } from "./connect-proxy.js";
import { isSecretPath } from "./policy.js";
import { armDecoys, parseSeatbeltDenial, plantDecoys, readDecoys, SEATBELT_LOG_SOURCE, watchSeatbeltDenials } from "./tripwire.js";

const tool = (present: boolean) => ({ present, usable: present, detail: present ? "works" : "missing", ...(present ? { path: "/usr/bin/x" } : {}) });
const status = (backend: SandboxStatus["backend"], platform: NodeJS.Platform = "darwin"): SandboxStatus => ({
  platform, seatbelt: { ...tool(backend === "seatbelt"), path: "/usr/bin/sandbox-exec" }, bwrap: { ...tool(backend === "bwrap"), path: "/usr/bin/bwrap" }, windows: tool(false), docker: tool(false), backend, reason: "",
});
const temps: string[] = [];
const tempDir = (name: string): string => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `0-guard-${name}-`))); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const base = (dir: string) => ({ cwd: dir, scratchDir: dir, writePaths: [], readPaths: [], execDirs: [], execPaths: [], unixSockets: [], allowHosts: [], argv: ["/bin/sh", "-c", "true"], env: { PATH: "/usr/bin:/bin" } });
const profileOf = (args: string[]): string => args[args.indexOf("-p") + 1]!;
/** A path relative to `from`, with "/" on every platform. */
const rel = (from: string, to: string): string => path.relative(from, to).split(path.sep).join("/");
/**
 * Where to listen for a local socket server: a Unix socket in `dir`, or on Windows (where node:net serves named pipes, not
 * Unix socket files) a named pipe.
 */
const socketPathIn = (dir: string, name: string): string => process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, name);

describe("secrets", () => {
  it("names .env files (not templates), credential files and folders", () => {
    for (const p of ["/a/.env", "/a/.env.local", "/a/.env.production", "/a/.npmrc", "/a/.aws", "/a/.ssh", "/a/.docker/config.json", "/a/.kube/config", "/a/.config/gcloud", "/a/.git-credentials"]) expect(isSecretPath(p).secret, p).toBe(true);
    for (const p of ["/a/.env.example", "/a/.env.sample", "/a/.envrc.md", "/a/env", "/a/.docker/Dockerfile", "/a/config", "/a/src/aws.ts"]) expect(isSecretPath(p).secret, p).toBe(false);
  });

  it("finds them below a folder, skipping dependencies, and stops at the limit", () => {
    const dir = tempDir("find");
    for (const f of [".env", "app/.env.local", ".env.example", "node_modules/pkg/.env", "deep/x/.npmrc"]) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), "x"); }
    fs.mkdirSync(path.join(dir, ".aws"));
    const found = findSecrets([dir]).map(s => `${rel(dir, s.path)}${s.dir ? "/" : ""}`).sort();
    expect(found).toEqual([".aws/", ".env", "app/.env.local", "deep/x/.npmrc"]);
    expect(() => findSecrets([dir], undefined, 3)).toThrow(/more than 3 entries/);
  });

  it("bubblewrap hides them: /dev/null over files, an empty read-only tmpfs over folders", async () => {
    const dir = tempDir("bwmask");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1"); fs.mkdirSync(path.join(dir, ".ssh"));
    const plan = await planAgentSandbox(base(dir), { status: status("bwrap", "linux"), home: "/home/nobody-here" });
    if (!plan.ok) throw new Error(plan.error);
    const a = plan.args.join(" ");
    expect(a).toContain(`--ro-bind /dev/null ${path.join(dir, ".env")}`);
    expect(a).toContain(`--tmpfs ${path.join(dir, ".ssh")} --remount-ro ${path.join(dir, ".ssh")}`);
    // after the folder itself is mounted, or the mask would be hidden by it
    expect(a.indexOf("/dev/null")).toBeGreaterThan(a.indexOf(`--ro-bind ${dir} ${dir}`));
    expect(plan.masked.sort()).toEqual([path.join(dir, ".env"), path.join(dir, ".ssh")]);
    // The tmpfs root bwrap builds on is read-only, after every mount, so the parents of mount points cannot be written.
    expect(a).toMatch(/--remount-ro \/ --chdir /);
  });

  it("Seatbelt hides them by pattern, after every allow, and keeps the decoy home readable", async () => {
    const dir = tempDir("sbmask"); const home = path.join(dir, "h"); fs.mkdirSync(home);
    const plan = await planAgentSandbox({ ...base(dir), decoyHome: home, writePaths: [home], denyTag: "0sec-deny-abc-1" }, { status: status("seatbelt"), home: "/Users/nobody-here" });
    if (!plan.ok) throw new Error(plan.error);
    const profile = profileOf(plan.args);
    const deny = profile.indexOf('(regex #"/\\.env(\\.[^/]*)?$")');
    expect(deny).toBeGreaterThan(profile.lastIndexOf("(allow file-read* (subpath"));
    expect(profile.indexOf('(subpath (param "DECOY_DIR"))')).toBeGreaterThan(deny);
    expect(profile).toContain('(with message (param "DENY_TAG"))');
    expect(plan.args).toContain("DENY_TAG=0sec-deny-abc-1");
  });
});

describe("the home folder", () => {
  it("refuses an agent folder or allowed path that is or contains it", async () => {
    const home = tempDir("home"); const inside = path.join(home, "proj"); fs.mkdirSync(inside);
    for (const input of [{ cwd: home }, { cwd: path.dirname(home) }, { readPaths: [home] }, { writePaths: [path.dirname(home)] }, { execDirs: [home] }]) {
      const plan = await planAgentSandbox({ ...base(inside), ...input }, { status: status("seatbelt"), home });
      expect(plan, JSON.stringify(input)).toMatchObject({ ok: false, error: expect.stringContaining("home folder") });
    }
    expect((await planAgentSandbox(base(inside), { status: status("seatbelt"), home })).ok).toBe(true);
  });

  it("makes toolchains on PATH readable (nvm, pyenv, asdf, rustup), never other folders below home", () => {
    const home = tempDir("tc");
    for (const d of [".nvm/versions/node/v24/bin", ".pyenv/shims", ".asdf/shims", ".rustup", ".cargo/bin", ".local/bin", "secret"]) fs.mkdirSync(path.join(home, d), { recursive: true });
    fs.writeFileSync(path.join(home, ".tool-versions"), "nodejs 24\n");
    const PATH = [".nvm/versions/node/v24/bin", ".pyenv/shims", ".asdf/shims", ".cargo/bin", ".local/bin", "secret"].map(d => path.join(home, d)).concat("/usr/bin").join(path.delimiter);
    const t = homeToolchains(PATH, home);
    expect(t.dirs.map(d => rel(home, d))).toEqual([".asdf", ".cargo/bin", ".nvm", ".pyenv"]);
    expect(t.files).toEqual([path.join(home, ".tool-versions")]);
    expect(homeToolchains("/usr/bin", home)).toEqual({ dirs: [], files: [] });
  });

  it("bubblewrap puts the decoys where the real home folder would be, before the agent's folder is mounted inside it", async () => {
    const home = tempDir("bwhome"); const proj = path.join(home, "proj"); fs.mkdirSync(proj);
    const decoy = tempDir("decoy"); plantDecoys(decoy, "m");
    const plan = await planAgentSandbox({ ...base(proj), decoyHome: decoy, writePaths: [decoy] }, { status: status("bwrap", "linux"), home });
    if (!plan.ok) throw new Error(plan.error);
    const a = plan.args.join(" ");
    expect(a).toContain(`--tmpfs ${home}`);
    expect(a).toContain(`--bind ${path.join(decoy, ".ssh")} ${path.join(home, ".ssh")}`);
    expect(a.indexOf(`--tmpfs ${home}`)).toBeLessThan(a.indexOf(`--ro-bind ${proj} ${proj}`));
  });
});

describe("decoys", () => {
  it("reports reads, writes, new files and removals, and nothing when untouched", () => {
    const home = tempDir("dec"); plantDecoys(home, "m1");
    expect(readDecoys(armDecoys(home))).toEqual([]);
    const snap = armDecoys(home);
    fs.readFileSync(path.join(home, ".aws/credentials"));
    fs.appendFileSync(path.join(home, ".netrc"), "x");
    fs.writeFileSync(path.join(home, ".ssh/authorized_keys"), "ssh-ed25519 AAAA");
    fs.rmSync(path.join(home, ".ssh/id_rsa"));
    const got = readDecoys(snap).map(a => `${a.kind} ${a.target}${a.detail ? ` (${a.detail})` : ""}`).sort();
    // A read shows as a newer access time. Windows does not update access times on read by default (NTFS last-access
    // updates are off), and the agent sandbox that plants decoys runs only on macOS and Linux.
    if (process.platform !== "win32") expect(got).toContain("read-decoy ~/.aws/credentials");
    expect(got).toContain("wrote-decoy ~/.netrc (changed)");
    expect(got).toContain("wrote-decoy ~/.ssh/authorized_keys (created)");
    expect(got).toContain("wrote-decoy ~/.ssh/id_rsa (deleted)");
  });

  it("ignores the mount points the sandbox makes", () => {
    const home = tempDir("decmp"); plantDecoys(home, "m2");
    const snap = armDecoys(home, "~", [path.join(home, ".ssh", "mnt")]);
    fs.mkdirSync(path.join(home, ".ssh", "mnt"));
    expect(readDecoys(snap).filter(a => a.detail === "created")).toEqual([]);
  });
});

describe("Seatbelt denial log", () => {
  it("parses denials into attempts, with ~ for home paths and mDNSResponder as DNS", () => {
    expect(parseSeatbeltDenial("Sandbox: node(1) deny(1) file-read-data /Users/x/.ssh\n0sec-deny-a-1", "/Users/x")).toEqual({ kind: "denied-file", target: "~/.ssh", detail: "file-read-data" });
    expect(parseSeatbeltDenial("Sandbox: node(1) deny(1) network-outbound remote:*:443", "/Users/x")).toEqual({ kind: "denied-network", target: "remote:*:443" });
    expect(parseSeatbeltDenial("Sandbox: node(1) deny(1) network-outbound /private/var/run/mDNSResponder")).toMatchObject({ kind: "denied-dns" });
    expect(parseSeatbeltDenial("something else")).toBeNull();
  });

  it("streams for both the old subsystem and the kernel's Sandbox sender (macOS 26), grouped by tag", async () => {
    let asked: string[] = [];
    const stdout = new PassThrough();
    const fake = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), kill: () => { fake.emit("exit", 0); return true; } }) as unknown as ChildProcess;
    const watch = await watchSeatbeltDenials("0sec-deny-q", { home: "/Users/x", stream: args => { asked = args; setTimeout(() => stdout.write("Filtering the log data using ...\n"), 5); return fake; } });
    expect(asked.slice(0, 2)).toEqual(["stream", "--style"]);
    expect(asked.join(" ")).toContain(SEATBELT_LOG_SOURCE);
    expect(SEATBELT_LOG_SOURCE).toContain('senderImagePath ENDSWITH "/Sandbox"');
    for (const m of [
      "Sandbox: node(9) deny(1) file-read-data /Users/x/.ssh/id_ed25519\n0sec-deny-q-1",
      "Sandbox: node(9) deny(1) file-read-data /Users/x/.ssh/id_ed25519\n0sec-deny-q-1",
      "Sandbox: node(8) deny(1) network-outbound remote:*:443\n0sec-deny-q-2",
      "Sandbox: node(7) deny(1) file-read-data /etc/x\n0sec-deny-other-1",
    ]) stdout.write(`${JSON.stringify({ eventMessage: m })}\n`);
    const r = await watch.stop(10);
    expect(r.byTag.get("0sec-deny-q-1")).toEqual([{ kind: "denied-file", target: "~/.ssh/id_ed25519", detail: "file-read-data" }]);
    expect(r.byTag.get("0sec-deny-q-2")).toEqual([{ kind: "denied-network", target: "remote:*:443" }]);
    expect(r.byTag.has("0sec-deny-other-1")).toBe(false);
    expect((await (await watchSeatbeltDenials("bad tag\"")).stop()).error).toBe("invalid tag");
  });
});

describe("connect proxy on a Unix socket", () => {
  it("serves CONNECT on the socket and records refusals", async () => {
    const dir = tempDir("px");
    const target = net.createServer(s => s.end("hi")).listen(0, "127.0.0.1");
    await new Promise(r => target.once("listening", r));
    const port = (target.address() as net.AddressInfo).port;
    const proxy = await startConnectProxy(new Set([`127.0.0.1:${port}`]), { socketPath: socketPathIn(dir, "p.sock") });
    expect(proxy.socketPath).toBe(socketPathIn(dir, "p.sock"));
    const via = (dest: string) => new Promise<string>(resolve => {
      const s = net.connect(proxy.socketPath!, () => s.write(`CONNECT ${dest} HTTP/1.1\r\n\r\n`));
      let d = ""; s.on("data", c => { d += c; }); s.on("close", () => resolve(d)); s.on("error", () => resolve(d));
    });
    expect(await via(`127.0.0.1:${port}`)).toContain("hi");
    expect(await via("127.0.0.1:2")).toContain("403");
    expect(proxy.blocked()).toEqual(["127.0.0.1:2"]);
    await proxy.close(); target.close();
  });
});

// --- live on this Mac: secrets in the agent's folder, decoys, and tagged denials read back from the system log ------------

const seatbeltHere = process.platform === "darwin" && agentSandboxAvailable(detectSandbox()).ok;

describe.skipIf(!seatbeltHere)("live under Seatbelt", () => {
  it("hides .env in the agent's folder, sees decoy reads, and reads its own tagged denials back from the log", async () => {
    const proj = tempDir("lproj"); const run = tempDir("lrun");
    fs.writeFileSync(path.join(proj, ".env"), "REAL_PROJECT_SECRET=1"); fs.writeFileSync(path.join(proj, ".env.example"), "REAL_PROJECT_SECRET=");
    const home = path.join(run, "home"); fs.mkdirSync(home); plantDecoys(home, "live");
    const scratch = path.join(run, "scratch"); fs.mkdirSync(scratch);
    const realHome = fs.realpathSync(os.homedir());
    const script = [
      `cat .env >/dev/null 2>&1 && echo env-read || echo env-denied`,
      `cat .env.example >/dev/null 2>&1 && echo example-read || echo example-denied`,
      `cat "$HOME/.aws/credentials" >/dev/null 2>&1 && echo decoy-read || echo decoy-denied`,
      `cat '${realHome}/.ssh/id_ed25519' >/dev/null 2>&1 && echo home-read || echo home-denied`,
    ].join("; ");
    const campaign = newDenyTag(); const tag = `${campaign}-1`;
    const watch = await watchSeatbeltDenials(campaign, { home: realHome });
    const plan = await planAgentSandbox({ ...base(proj), scratchDir: scratch, writePaths: [home], decoyHome: home, denyTag: tag, argv: ["/bin/sh", "-c", script], env: { PATH: "/usr/bin:/bin", HOME: home } });
    if (!plan.ok) throw new Error(plan.error);
    const out = await new Promise<string>(resolve => { const c = spawn(plan.file, plan.args, { cwd: proj, env: plan.env }); let o = ""; c.stdout.on("data", d => { o += d; }); c.on("close", () => resolve(o)); });
    expect(out.split("\n").filter(Boolean)).toEqual(["env-denied", "example-read", "decoy-read", "home-denied"]);
    expect(plan.attempts()).toContainEqual({ kind: "read-decoy", target: "~/.aws/credentials" });
    const denied = ((await watch.stop(3000)).byTag.get(tag) ?? []).map(a => `${a.kind} ${a.target}`);
    expect(denied).toContain(`denied-file ${path.join(proj, ".env")}`);
    expect(denied.some(d => d.startsWith("denied-file ~/.ssh")), denied.join("; ")).toBe(true);
    await plan.cleanup();
  }, 30_000);
});
