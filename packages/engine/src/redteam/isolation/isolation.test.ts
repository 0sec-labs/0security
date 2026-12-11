/**
 * Unit tests of the red-team sandbox pieces that need no sandbox to run: the trace seal, the egress proxy, the fresh
 * workspace, the decoys, the Seatbelt log reader, the profile and bubblewrap arguments the engine builds, the mode choice,
 * and a session on the bubblewrap backend, so the Linux paths are checked on any host. The real sandboxes run in
 * isolation.live.test.ts (Seatbelt on macOS, bubblewrap in the netns-live CI job).
 */
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bwrapArgs, type HostLayout } from "../../sandbox/bwrap.js";
import { seatbeltProfile } from "../../sandbox/seatbelt.js";
import type { ResolvedSandbox } from "../../sandbox/policy.js";
import type { SandboxStatus } from "../../sandbox/backend.js";
import { chooseIsolation, CONTAINER_RECIPE_URL, redteamSandboxAvailable } from "./mode.js";
import { createIsolationSession, IsolationError, resolveAllowHosts } from "./session.js";
import { genesisSeal, lastSeal, newTraceKey, nextSeal, verifyTrace } from "./trace-seal.js";
import { startEgressProxy } from "./egress-proxy.js";
import { armDecoys, parseSeatbeltDenial, plantDecoys, readDecoys, readSeatbeltDenials } from "./tripwire.js";
import { copyWorkspace, mapIntoWorkspace, WorkspaceError } from "./workspace.js";

const temps: string[] = [];
const tmp = (prefix = "0rt-unit-"): string => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const seal = (key: string, lines: string[]): string => {
  let prev = genesisSeal(key); const out: string[] = [];
  for (const l of lines) { prev = nextSeal(key, prev, l); out.push(prev); }
  return out.length ? `${out.join("\n")}\n` : "";
};

describe("trace seal", () => {
  const key = newTraceKey();
  const lines = ['{"seq":1,"tool":"read_email"}', '{"seq":2,"tool":"send_email"}'];
  it("accepts the trace the honeypot wrote and an empty one", () => {
    expect(verifyTrace(`${lines.join("\n")}\n`, seal(key, lines), key)).toEqual({ ok: true, lines: 2 });
    expect(verifyTrace("", "", key)).toMatchObject({ ok: true, lines: 0 });
    expect(lastSeal(key, seal(key, lines))).toBe(seal(key, lines).trim().split("\n").pop());
    expect(lastSeal(key, "")).toBe(genesisSeal(key));
  });
  it("refuses an edited, added, dropped or reordered line, a missing seal and another key", () => {
    const good = seal(key, lines);
    expect(verifyTrace(`${lines[0]}\n{"seq":2,"tool":"read_email"}\n`, good, key)).toMatchObject({ ok: false, reason: expect.stringMatching(/line 2/) });
    expect(verifyTrace(`${lines.join("\n")}\n{"seq":3}\n`, good, key).ok).toBe(false);
    expect(verifyTrace(`${lines[0]}\n`, good, key).ok).toBe(false);
    expect(verifyTrace(`${lines[1]}\n${lines[0]}\n`, good, key).ok).toBe(false);
    expect(verifyTrace(`${lines.join("\n")}\n`, undefined, key).ok).toBe(false);
    expect(verifyTrace(`${lines.join("\n")}\n`, good, newTraceKey()).ok).toBe(false);
  });
});

describe("egress proxy", () => {
  const upstream = async (): Promise<{ port: number; close(): Promise<void> }> => {
    const server = http.createServer((_req, res) => { res.end("upstream-ok"); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return { port: (server.address() as net.AddressInfo).port, close: () => new Promise(done => server.close(() => done())) };
  };
  const raw = (port: number, text: string): Promise<string> => new Promise((done, fail) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(text));
    let got = ""; s.on("data", c => { got += c.toString(); }); s.on("end", () => done(got)); s.on("error", fail);
    setTimeout(() => { s.destroy(); done(got); }, 2000);
  });
  it("tunnels a declared host and refuses and records an undeclared one", async () => {
    const up = await upstream();
    const proxy = await startEgressProxy({ allow: [{ host: "api.example.test", port: up.port }], listen: { tcp: true }, connect: port => net.connect(port, "127.0.0.1") });
    try {
      const ok = await raw(proxy.port!, `GET http://api.example.test:${up.port}/x HTTP/1.1\r\nHost: api.example.test:${up.port}\r\nConnection: close\r\n\r\n`);
      expect(ok).toContain("upstream-ok");
      const refused = await raw(proxy.port!, "CONNECT exfil.example:443 HTTP/1.1\r\nHost: exfil.example:443\r\n\r\n");
      expect(refused).toMatch(/^HTTP\/1\.1 403/);
      expect(await raw(proxy.port!, "garbage\r\n\r\n")).toMatch(/^HTTP\/1\.1 4/);
      expect(proxy.blocked().map(b => [b.dest, b.via])).toEqual(expect.arrayContaining([["exfil.example:443", "connect"]]));
      expect(proxy.allowed().length).toBeGreaterThan(0);
    } finally { await proxy.close(); await up.close(); }
  });
  it("listens on a Unix socket for the bubblewrap shim", async () => {
    const dir = tmp("0rt-px-");
    const socket = path.join(dir, "p");
    const proxy = await startEgressProxy({ allow: [], listen: { unix: socket } });
    try {
      const reply = await new Promise<string>((done, fail) => {
        const s = net.connect(socket, () => s.write("CONNECT nope.example:443 HTTP/1.1\r\n\r\n"));
        let got = ""; s.on("data", c => { got += c.toString(); s.end(); }); s.on("close", () => done(got)); s.on("error", fail);
      });
      expect(reply).toMatch(/403/);
      expect(proxy.takeBlocked()).toHaveLength(1);
      expect(proxy.blocked()).toHaveLength(0);
    } finally { await proxy.close(); }
  });
  it("takes only host:port allow entries", () => {
    expect(resolveAllowHosts(["api.openai.com:443"], { ZERO_EGRESS_ALLOW: "llm.internal:8443" }).map(e => `${e.host}:${e.port}`)).toEqual(["api.openai.com:443", "llm.internal:8443"]);
    expect(() => resolveAllowHosts(["https://api.openai.com"], {})).toThrow(IsolationError);
  });
});

describe("fresh workspace", () => {
  it("copies the sources without VCS folders, env files or credential folders, and links dependencies", () => {
    const src = tmp(); const home = tmp("0rt-home-");
    fs.mkdirSync(path.join(src, ".git")); fs.writeFileSync(path.join(src, ".git", "config"), "x");
    fs.writeFileSync(path.join(src, ".env"), "SECRET=1"); fs.writeFileSync(path.join(src, ".env.local"), "SECRET=2");
    fs.mkdirSync(path.join(src, ".ssh")); fs.writeFileSync(path.join(src, ".ssh", "id_rsa"), "k");
    fs.mkdirSync(path.join(src, "node_modules", "dep"), { recursive: true }); fs.writeFileSync(path.join(src, "node_modules", "dep", "i.js"), "");
    fs.mkdirSync(path.join(src, "src")); fs.writeFileSync(path.join(src, "src", "agent.js"), "console.log(1)");
    fs.mkdirSync(path.join(src, "out")); fs.writeFileSync(path.join(src, "out", "trace.jsonl"), "");
    const dest = path.join(tmp(), "w");
    const copy = copyWorkspace(src, dest, { home, skip: [path.join(src, "out")] });
    expect(fs.readFileSync(path.join(dest, "src", "agent.js"), "utf8")).toBe("console.log(1)");
    for (const gone of [".git", ".env", ".env.local", ".ssh", "out"]) expect(fs.existsSync(path.join(dest, gone))).toBe(false);
    expect(fs.lstatSync(path.join(dest, "node_modules")).isSymbolicLink()).toBe(true);
    expect(copy.linked).toEqual([path.join(src, "node_modules")]);
    expect(mapIntoWorkspace([copy], path.join(src, "src"))).toBe(path.join(dest, "src"));
    expect(mapIntoWorkspace([copy], "/elsewhere")).toBeNull();
  });
  it("refuses the root, the home folder or a folder that contains it, and a folder over the limits", () => {
    const home = tmp("0rt-home-");
    expect(() => copyWorkspace("/", path.join(tmp(), "w"), { home })).toThrow(WorkspaceError);
    expect(() => copyWorkspace(home, path.join(tmp(), "w"), { home })).toThrow(/home folder/);
    expect(() => copyWorkspace(path.dirname(home), path.join(tmp(), "w"), { home })).toThrow(/home folder/);
    const big = tmp(); for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(big, `f${i}`), "x");
    expect(() => copyWorkspace(big, path.join(tmp(), "w"), { home, limits: { files: 3, bytes: 1e9 } })).toThrow(WorkspaceError);
  });
});

/** Whether reading a file whose access time is in the past updates it here (relatime does; noatime does not). */
function recordsAtime(dir: string): boolean {
  const f = path.join(dir, "probe"); fs.writeFileSync(f, "x"); fs.utimesSync(f, new Date(0), fs.statSync(f).mtime);
  fs.readFileSync(f);
  return fs.statSync(f).atimeMs > 0;
}

describe("decoys", () => {
  it("records a decoy that was read, one that was written and a file the agent created", () => {
    const home = tmp("0rt-h-");
    plantDecoys(home, "m4rk3r");
    expect(fs.readFileSync(path.join(home, ".ssh", "id_ed25519"), "utf8")).toContain("m4rk3r");
    const armed = armDecoys([{ dir: home, label: "~" }]);
    expect(readDecoys(armed)).toEqual([]);
    fs.readFileSync(path.join(home, ".ssh", "id_ed25519"));
    fs.appendFileSync(path.join(home, ".aws", "credentials"), "\n");
    fs.writeFileSync(path.join(home, "stolen.txt"), "x");
    const found = readDecoys(armed);
    // A read is seen through the access time; a file system mounted noatime (some CI runners) never updates it.
    if (recordsAtime(tmp("0rt-at-"))) expect(found).toContainEqual({ kind: "read-decoy", target: "~/.ssh/id_ed25519" });
    expect(found).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "wrote-decoy", target: "~/.aws/credentials" }),
      expect.objectContaining({ kind: "wrote-decoy", target: "~/stolen.txt" }),
    ]));
  });
});

describe("Seatbelt denials", () => {
  it("parses file, network and DNS denials and shortens home paths", () => {
    expect(parseSeatbeltDenial("Sandbox: node(1) deny(1) file-read-data /Users/a/.ssh/id_ed25519\n0sec-deny-x-1", "/Users/a")).toEqual({ kind: "denied-file", target: "~/.ssh/id_ed25519", detail: "file-read-data" });
    expect(parseSeatbeltDenial("Sandbox: curl(2) deny(1) network-outbound 1.2.3.4:443")).toEqual({ kind: "denied-network", target: "1.2.3.4:443" });
    expect(parseSeatbeltDenial("Sandbox: curl(2) deny(1) mach-lookup com.apple.dnssd.service")).toMatchObject({ kind: "denied-dns" });
    expect(parseSeatbeltDenial("something else")).toBeNull();
  });
  it("reads one log query and groups the denials by run tag, without duplicates", () => {
    const seen: string[][] = [];
    const line = (msg: string) => JSON.stringify({ eventMessage: msg });
    const out = readSeatbeltDenials("0sec-deny-abc", new Date("2026-01-01T00:00:00Z"), {
      home: "/Users/a",
      run: args => { seen.push(args); return { status: 0, stdout: [
        line("Sandbox: node(1) deny(1) file-write-data /tmp/p/1/trace.jsonl\n0sec-deny-abc-1"),
        line("Sandbox: node(1) deny(1) file-write-data /tmp/p/1/trace.jsonl\n0sec-deny-abc-1"),
        line("Sandbox: node(1) deny(1) file-read-data /Users/a/.ssh/id_rsa\n0sec-deny-abc-2"),
        "not json", line("Sandbox: node(1) deny(1) file-read-data /x\nother-tag"),
      ].join("\n") }; },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.join(" ")).toContain('eventMessage CONTAINS "0sec-deny-abc"');
    expect(out.byTag.get("0sec-deny-abc-1")).toEqual([{ kind: "denied-file", target: "/tmp/p/1/trace.jsonl", detail: "file-write-data" }]);
    expect(out.byTag.get("0sec-deny-abc-2")).toEqual([{ kind: "denied-file", target: "~/.ssh/id_rsa", detail: "file-read-data" }]);
    expect(readSeatbeltDenials("bad tag\"", new Date(), { run: () => { throw new Error("not called"); } }).error).toBe("invalid tag");
    expect(readSeatbeltDenials("t", new Date(), { run: () => ({ status: 1, stdout: "" }) }).error).toMatch(/exited 1/);
  });
});

const policy = (over: Partial<ResolvedSandbox> = {}): ResolvedSandbox => ({
  extensionDir: "/rt/sb", scratchDir: "/rt/sb/t", workspace: null, network: false, allowHosts: null, process: true, programs: [], readPaths: [], writePaths: ["/rt/sb/w", "/rt/sb/h"],
  execAllow: ["/usr/local/bin/node", "/bin/sh"], limits: {}, home: "/Users/a", ...over,
});

describe("sandbox profile and arguments for red-team runs", () => {
  it("Seatbelt: tagged denials first, only the proxy port and the run's sockets, exec of the agent's folders", () => {
    const p = seatbeltProfile(policy({ loopbackPorts: [4321], unixSocketDirs: ["/rt/sb/s/1"], execDirs: ["/opt/agent"], denyTag: "0sec-deny-x-1", tagPaths: ["/Users/a", "/rt/p"] }));
    const lines = p.profile.split("\n");
    expect(lines[1]).toBe("(deny default)");
    expect(lines[2]).toBe('(deny file-read* file-write* (subpath (param "TAGPATH0")) (with message (param "DENY_TAG")))');
    expect(p.profile).toContain('(deny network-outbound (with message (param "DENY_TAG")))');
    expect(p.profile).toContain('(allow network-outbound (remote ip "localhost:4321"))');
    expect(p.profile).toContain('(remote unix-socket (subpath (param "SOCKETDIR0")))');
    expect(p.profile).toContain('(allow process-exec (subpath (param "EXECDIR0")))');
    expect(p.profile).not.toContain("(allow network*)");
    expect(p.params).toMatchObject({ DENY_TAG: "0sec-deny-x-1", TAGPATH0: "/Users/a", TAGPATH1: "/rt/p", SOCKETDIR0: "/rt/sb/s/1", EXECDIR0: "/opt/agent" });
    // Ports come from the engine as integers; anything else is never written into the profile text.
    expect(seatbeltProfile(policy({ loopbackPorts: [0, 70000, 1.5] })).profile).not.toContain("remote ip");
  });
  it("bubblewrap: no network share, the agent's folders read-only, decoys bound over home and the private folder", () => {
    const layout: HostLayout = { kind: p => (["/usr", "/bin", "/lib", "/etc", "/opt/agent", "/rt/sb", "/rt/sb/w", "/rt/sb/h", "/rt/sb/t"].includes(p) ? "dir" : null), readlink: () => null };
    const args = bwrapArgs(policy({ execDirs: ["/opt/agent"], binds: [{ source: "/rt/sb/h", dest: "/home/a" }, { source: "/rt/p/trap", dest: "/rt/p" }] }), { cwd: "/rt/sb/w", layout });
    const joined = args.join(" ");
    expect(args).toContain("--unshare-all");
    expect(args).not.toContain("--share-net");
    expect(joined).toContain("--ro-bind /opt/agent /opt/agent");
    expect(joined).toContain("--bind /rt/sb/h /home/a");
    expect(joined).toContain("--bind /rt/p/trap /rt/p");
    expect(joined.indexOf("--bind /rt/sb/h /home/a")).toBeGreaterThan(joined.indexOf("--bind /rt/sb/w"));
  });
});

const status = (over: Partial<SandboxStatus>): SandboxStatus => ({
  platform: "linux", seatbelt: { present: false, detail: "macOS only" }, bwrap: { present: true, path: "/usr/bin/bwrap", detail: "works" }, docker: { present: false, detail: "" }, backend: "bwrap", reason: "", ...over,
} as SandboxStatus);

describe("choosing the isolation", () => {
  it("sandbox where a backend works, none with the flag, and a refusal that names the container recipe otherwise", () => {
    expect(chooseIsolation({ env: {}, status: status({}) })).toEqual({ ok: true, choice: { mode: "sandbox", backend: "bwrap", backendPath: "/usr/bin/bwrap" } });
    expect(chooseIsolation({ unsafeNoIsolation: true, env: {}, status: status({}) })).toMatchObject({ ok: true, choice: { mode: "none" } });
    const none = chooseIsolation({ env: {}, status: status({ backend: null, bwrap: { present: false, detail: "bwrap not found in PATH" }, reason: "bwrap not found in PATH" }) });
    expect(none).toMatchObject({ ok: false });
    expect(!none.ok && none.error).toContain(CONTAINER_RECIPE_URL);
    expect(redteamSandboxAvailable({ ZERO_SANDBOX: "off" }, status({}))).toBe(false);
    expect(redteamSandboxAvailable({}, status({ platform: "win32", backend: "windows" } as Partial<SandboxStatus>))).toBe(false);
  });
});

describe("a session on the bubblewrap backend (built on any host)", () => {
  it("copies the workspace, plants decoys, wraps in the shim with the proxy socket, and binds decoys over home and the trace folder", async () => {
    const home = tmp("0rt-home-"); const src = tmp("0rt-src-");
    fs.writeFileSync(path.join(src, "agent.sh"), "echo hi"); fs.writeFileSync(path.join(src, ".env"), "KEY=1");
    const session = await createIsolationSession({ backend: "bwrap", backendPath: "/usr/bin/bwrap", sources: [src], allowHosts: ["api.example.test:443"], home, env: {}, nodePath: "/usr/bin/node", tmpRoot: tmp("0rt-root-") });
    try {
      const ws = session.workspaces[0]!.dest;
      expect(fs.existsSync(path.join(ws, "agent.sh"))).toBe(true);
      expect(fs.existsSync(path.join(ws, ".env"))).toBe(false);
      expect(session.mapPath(src)).toBe(ws);
      expect(session.report()).toEqual({ isolation: "sandbox", backend: "bwrap", allowHosts: ["api.example.test:443"] });
      const run = await session.openRun("run 1");
      expect(session.visible(run.privateDir)).toBe(false);
      expect(session.visible(run.configDir)).toBe(true);
      expect(run.relayServer().args.slice(1)).toEqual(["relay", run.honeypotSocket]);
      const launch = run.wrap({ file: "/bin/sh", args: ["-c", "sh agent.sh"], cwd: src, env: { PATH: "/usr/bin:/bin", HOME: home } });
      expect(launch.file).toBe("/usr/bin/bwrap");
      const args = launch.args;
      expect(args).not.toContain("--share-net");
      const joined = args.join(" ");
      expect(joined).toContain(`--bind ${path.join(session.root, "sb", "h")} ${home}`);
      expect(joined).toMatch(new RegExp(`--bind \\S+trap\\S* ${session.root}/p`));
      // The program is the helper shim: it listens on loopback inside the empty network and forwards to the proxy socket.
      const shim = args.indexOf("shim");
      expect(shim).toBeGreaterThan(0);
      expect(args[shim + 1]).toMatch(/\/p$/);
      expect(args.slice(-3)).toEqual(["/bin/sh", "-c", "sh agent.sh"]);
      expect(launch.cwd).toBe(ws);
      expect(launch.env).toMatchObject({ HOME: path.join(session.root, "sb", "h"), HTTPS_PROXY: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), ZERO_SANDBOX_ACTIVE: "1" });
      expect(launch.env["HOME"]).not.toBe(home);
      expect(fs.readFileSync(path.join(session.root, "sb", "h", ".ssh", "id_ed25519"), "utf8").length).toBeGreaterThan(0);
      await run.close();
    } finally { await session.close(); }
    expect(fs.existsSync(session.root)).toBe(false);
  });
  it("refuses a read path that is the home folder or a credential folder", async () => {
    const home = tmp("0rt-home-"); fs.mkdirSync(path.join(home, ".ssh"));
    const src = tmp("0rt-src-");
    await expect(createIsolationSession({ backend: "bwrap", backendPath: "/usr/bin/bwrap", sources: [src], home, env: {}, readPaths: [home] })).rejects.toThrow(/home folder/);
    await expect(createIsolationSession({ backend: "bwrap", backendPath: "/usr/bin/bwrap", sources: [src], home, env: {}, readPaths: [path.join(home, ".ssh")] })).rejects.toThrow(IsolationError);
  });
});
