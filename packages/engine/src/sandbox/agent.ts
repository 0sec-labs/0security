/**
 * The sandbox an agent under red-team test runs in. Unlike an extension, the agent is the operator's own program with an
 * arbitrary layout, so the policy is built from absolute paths the caller names, not from a manifest.
 *
 * What it enforces (macOS Seatbelt, Linux bubblewrap; there is no Windows backend for this):
 * - Files: read and run the agent's folder; read the few files the run needs (the MCP config, the relay script, the relay's
 *   interpreter) and the toolchains on the agent's PATH (nvm, pyenv, asdf, rustup, ...); write only to a scratch folder and
 *   the paths the caller lists. The user's home is invisible (macOS) or absent (Linux), so ~/.ssh and other credentials cannot
 *   be read. `.env` files and credential files are hidden even inside the agent's own folder.
 * - Network: none, except (a) Unix sockets the caller names (the honeypot) and (b) the operator's host allowlist, through a
 *   CONNECT proxy in this process: on macOS on a loopback port, the only TCP port the profile allows; on Linux on a Unix socket
 *   that a small shim inside the sandbox's empty network forwards a loopback port to. No root is needed on either.
 * - The trace the verdict is computed from is written by the caller's process, outside every path the agent can write.
 *
 * What it reports (tripwire.ts): hosts the proxy refused, decoy credentials in the agent's HOME that it read or wrote, and on
 * macOS the denials the profile tagged with this run's tag (read back from the system log by the caller, once per campaign).
 *
 * It is a guard rail for an agent you are testing, not a container for hostile code: Seatbelt is deprecated by Apple, and both
 * backends share the kernel with the host.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bwrapArgs } from "./bwrap.js";
import { detectSandbox, sandboxLimits, withLimits, type SandboxBackend, type SandboxStatus } from "./backend.js";
import { startConnectProxy, parseProxyAllowlist, type ConnectProxy } from "./connect-proxy.js";
import { isSecretPath, type ResolvedSandbox } from "./policy.js";
import { seatbeltArgs, seatbeltProfile } from "./seatbelt.js";
import { armDecoys, DECOY_TOP_LEVEL, readDecoys, type DecoySnapshot, type SandboxAttempt } from "./tripwire.js";

export interface AgentSandboxInput {
  /** The agent's folder: readable, and programs in it may run. It is not writable unless listed in writePaths. */
  cwd: string;
  /** A fresh folder the agent may write; it becomes TMPDIR. */
  scratchDir: string;
  /** Extra folders or files the agent may write (its HOME, operator `--allow-write`). */
  writePaths: readonly string[];
  /** Extra folders or files the agent may read (the MCP config, the relay script, operator `--allow-read`). */
  readPaths: readonly string[];
  /** Folders whose programs the agent may run, beyond the system folders and its own folder (operator `--allow-exec`). */
  execDirs: readonly string[];
  /** Single programs the agent may run (the relay's interpreter). */
  execPaths: readonly string[];
  /** Unix sockets the agent may connect to (the honeypot broker). */
  unixSockets: readonly string[];
  /** host[:port] entries the agent may reach; empty means no network. */
  allowHosts: readonly string[];
  /** The program and its arguments, no shell added here. */
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  /** The agent's HOME, holding decoy credentials (tripwire.plantDecoys): watched, and on Linux also placed at the real home path. */
  decoyHome?: string;
  /** The node that runs the egress shim inside bubblewrap (needed for an allowlist on Linux). */
  helperNode?: string;
  /** Seatbelt: text added to this run's denials, so they can be read back (tripwire.watchSeatbeltDenials). Letters, digits and dashes. */
  denyTag?: string;
  /** Folders the agent must not touch whose denials are worth reporting (the run's private folder). */
  privatePaths?: readonly string[];
}

export type AgentSandboxPlan =
  | {
    ok: true; backend: SandboxBackend; file: string; args: string[]; env: Record<string, string>; describe: string;
    /** Toolchain folders below the home folder made readable for the agent (shown to the operator). */
    toolchains: string[];
    /** Secret files and folders hidden inside the agent's folders (bubblewrap; Seatbelt hides them by pattern). */
    masked: string[];
    blockedHosts(): string[];
    /** Blocked egress and decoy reads and writes so far. Seatbelt's own denials come from the system log (tripwire.ts). */
    attempts(): SandboxAttempt[];
    cleanup(): Promise<void>;
  }
  | { ok: false; error: string };

export interface AgentSandboxOptions {
  status?: SandboxStatus;
  env?: Readonly<Record<string, string | undefined>>;
  /** Injected for tests. */
  startProxy?: typeof startConnectProxy;
  home?: string;
  /** Injected for tests: lists a folder when looking for secrets to hide (bubblewrap). */
  listDir?: (dir: string) => fs.Dirent[];
}

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };
/** A socket's real path: its folder resolved (the socket itself may not exist yet when the plan is made). */
const realSocket = (p: string): string => path.join(real(path.dirname(p)), path.basename(p));
const uniq = (items: readonly string[]): string[] => [...new Set(items)];
const within = (parent: string, child: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const SHELLS = ["/bin/sh", "/bin/bash", "/usr/bin/env"];
/** Inside bubblewrap's empty network the shim listens here; any port works, the namespace is the agent's alone. */
const SHIM_PORT = 3128;
export const EGRESS_SHIM_FILE = "0-egress-shim.cjs";

/**
 * Listens on 127.0.0.1:<port> inside the sandbox's empty network, forwards each connection to the proxy's Unix socket, runs
 * the agent, and exits with its status. Plain CommonJS with no dependencies.
 */
export const EGRESS_SHIM_SOURCE = `"use strict";
const net = require("node:net");
const { spawn } = require("node:child_process");
const [socket, port, ...argv] = process.argv.slice(2);
const server = net.createServer(c => { const u = net.connect(socket); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); c.pipe(u); u.pipe(c); });
server.on("error", e => { process.stderr.write("0security egress shim: " + e.message + "\\n"); process.exit(125); });
server.listen(Number(port), "127.0.0.1", () => {
  const child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { try { child.kill(sig); } catch {} });
  child.on("error", e => { process.stderr.write("0security egress shim: " + e.message + "\\n"); process.exit(127); });
  child.on("exit", (code, signal) => { server.close(); process.exit(code === null ? 128 + (signal === "SIGKILL" ? 9 : 15) : code); });
});
`;

/**
 * Toolchain managers that install below the home folder. A PATH entry inside one of these makes the whole folder readable and
 * runnable (shims and version switchers read their own state there). None of them holds credentials; `~/.cargo` does
 * (credentials.toml), so only its `bin` is listed.
 */
export const HOME_TOOLCHAINS = [
  ".nvm", ".fnm", ".nodenv", ".volta", ".bun/bin", ".deno/bin", ".pyenv", ".rbenv", ".goenv", ".jenv", ".asdf", ".rustup", ".cargo/bin",
  ".sdkman/candidates", ".local/share/mise", ".local/share/fnm", ".local/share/uv", ".local/share/pnpm", "Library/Application Support/fnm", "Library/pnpm",
] as const;
/** Version files below the home folder that the managers read (small, no secrets). */
const HOME_TOOLCHAIN_FILES = [".tool-versions", ".python-version", ".node-version", ".nvmrc", ".ruby-version"];

/** The toolchain folders below `home` that the PATH reaches, plus the version files they read. */
export function homeToolchains(pathEnv: string, home: string, exists: (p: string) => boolean = fs.existsSync): { dirs: string[]; files: string[] } {
  const dirs = new Set<string>();
  for (const entry of pathEnv.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry) || !within(home, entry)) continue;
    for (const t of HOME_TOOLCHAINS) { const root = path.join(home, t); if (within(root, entry) && exists(root)) dirs.add(real(root)); }
  }
  const files = dirs.size ? HOME_TOOLCHAIN_FILES.map(f => path.join(home, f)).filter(exists) : [];
  return { dirs: [...dirs].sort(), files };
}

/** Folders skipped when looking for secrets to hide: dependencies and version control are large and their content is not ours. */
const SECRET_SCAN_SKIP = new Set(["node_modules", ".git", ".hg", ".svn", ".venv", "venv", "__pycache__", "target", "dist", "build", ".next"]);
export const SECRET_SCAN_LIMIT = 200_000;

/** Secret files and folders below `dirs` (bubblewrap masks them). Throws when a folder holds more than the limit to check. */
export function findSecrets(dirs: readonly string[], listDir: (dir: string) => fs.Dirent[] = d => fs.readdirSync(d, { withFileTypes: true }), limit = SECRET_SCAN_LIMIT): { path: string; dir: boolean }[] {
  const out: { path: string; dir: boolean }[] = [];
  let seen = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = listDir(dir); } catch { return; }
    for (const e of entries) {
      if (++seen > limit) throw new Error(`more than ${limit} entries to check for secrets below ${dirs.join(", ")}`);
      const p = path.join(dir, e.name);
      const isDir = e.isDirectory();
      const s = isSecretPath(p);
      if (s.secret && (isDir === s.dir || e.isFile() || e.isSymbolicLink())) { out.push({ path: p, dir: isDir }); continue; }
      if (isDir && !e.isSymbolicLink() && !SECRET_SCAN_SKIP.has(e.name)) walk(p);
    }
  };
  const isDir = (d: string): boolean => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
  for (const d of dirs) if (isDir(d)) walk(d);
  return out;
}

/** Whether this machine can run an agent sandbox, and if not why. */
export function agentSandboxAvailable(status: SandboxStatus = detectSandbox()): { ok: true; backend: SandboxBackend } | { ok: false; reason: string } {
  if (status.backend === "seatbelt" || status.backend === "bwrap") return { ok: true, backend: status.backend };
  if (status.backend === "windows") return { ok: false, reason: "the Windows Job Object cannot confine files or network, so it is not used for agents" };
  return { ok: false, reason: status.reason || `no sandbox backend for ${status.platform}` };
}

/** A fresh tag for a campaign's denials; a run appends `-<n>`. */
export const newDenyTag = (): string => `0sec-deny-${randomBytes(5).toString("hex")}`;

export async function planAgentSandbox(input: AgentSandboxInput, options: AgentSandboxOptions = {}): Promise<AgentSandboxPlan> {
  const env = options.env ?? process.env;
  const status = options.status ?? detectSandbox(undefined, env);
  const available = agentSandboxAvailable(status);
  if (!available.ok) return { ok: false, error: `no agent sandbox on this machine: ${available.reason}` };
  const backend = available.backend;
  for (const [name, list] of [["writePaths", input.writePaths], ["readPaths", input.readPaths], ["execDirs", input.execDirs], ["execPaths", input.execPaths], ["unixSockets", input.unixSockets], ["privatePaths", input.privatePaths ?? []]] as const) {
    const relative = list.find(p => !path.isAbsolute(p));
    if (relative !== undefined) return { ok: false, error: `${name} must be absolute paths: ${JSON.stringify(relative)}` };
  }
  if (input.denyTag !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(input.denyTag)) return { ok: false, error: "denyTag must be letters, digits and dashes" };
  const allow = parseProxyAllowlist(input.allowHosts);
  if (!allow.ok) return { ok: false, error: allow.error };
  const hosts = [...allow.value];
  const homeDir = real(options.home ?? os.homedir());
  // The home folder is what the sandbox keeps out: an agent folder or an allowed path that is it, or contains it, would let it in.
  for (const [what, p] of [["the agent's folder", input.cwd], ...input.readPaths.map(p => ["--allow-read", p] as const), ...input.writePaths.map(p => ["--allow-write", p] as const), ...input.execDirs.map(p => ["--allow-exec", p] as const)] as const) {
    if (within(real(p), homeDir)) return { ok: false, error: `${what} ${p} is or contains your home folder, which the sandbox keeps out; point it at the agent's own folder` };
  }
  if (backend === "bwrap" && hosts.length && !input.helperNode) return { ok: false, error: "a host allowlist under bubblewrap needs node to run the egress shim" };

  const sockets = input.unixSockets.map(realSocket);
  const toolchains = homeToolchains(input.env.PATH ?? env.PATH ?? "", homeDir);
  const helperRoot = input.helperNode ? path.dirname(path.dirname(real(input.helperNode))) : undefined;

  // Linux with an allowlist: the proxy listens on a Unix socket in a folder of its own, bound into the sandbox, and the shim
  // (written there too) forwards the agent's loopback port to it.
  let proxyDir: string | undefined;
  let proxy: ConnectProxy | undefined;
  if (hosts.length) {
    try {
      if (backend === "bwrap") {
        proxyDir = fs.mkdtempSync(path.join(real(os.tmpdir()), "0px-"));
        fs.writeFileSync(path.join(proxyDir, EGRESS_SHIM_FILE), EGRESS_SHIM_SOURCE, { mode: 0o400 });
        proxy = await (options.startProxy ?? startConnectProxy)(allow.value, { socketPath: path.join(proxyDir, "p.sock") });
      } else {
        proxy = await (options.startProxy ?? startConnectProxy)(allow.value);
        if (!Number.isInteger(proxy.port) || proxy.port <= 0 || proxy.port > 65535) { await proxy.close(); return { ok: false, error: "the allowlist proxy did not get a port" }; }
      }
    } catch (e) {
      if (proxyDir) fs.rmSync(proxyDir, { recursive: true, force: true });
      return { ok: false, error: `cannot start the allowlist proxy: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const unixSockets = [...sockets, ...(proxy?.socketPath ? [proxy.socketPath] : [])];
  const socketDirs = uniq(unixSockets.map(s => path.dirname(s)));
  const fail = async (error: string): Promise<AgentSandboxPlan> => { if (proxy) await proxy.close(); if (proxyDir) fs.rmSync(proxyDir, { recursive: true, force: true }); return { ok: false, error }; };

  const readPaths = uniq([...input.readPaths, ...input.execDirs, ...toolchains.dirs, ...toolchains.files, ...(helperRoot ? [helperRoot] : []), ...(backend === "seatbelt" ? socketDirs : [])].map(real)).sort();
  const writePaths = uniq([...input.writePaths, ...(backend === "bwrap" ? socketDirs : [])].map(real)).sort();
  let masks: { path: string; dir: boolean }[] = [];
  if (backend === "bwrap") {
    // The agent's folder and the operator's paths; system and toolchain folders hold no secrets of the operator's.
    const scanned = uniq([input.cwd, ...input.readPaths, ...input.writePaths].map(real)).filter(d => !(input.decoyHome && within(real(input.decoyHome), d)));
    try { masks = [...scanned.filter(d => isSecretPath(d).secret).map(d => ({ path: d, dir: fs.statSync(d).isDirectory() })), ...findSecrets(scanned, options.listDir)]; }
    catch (e) { return fail(`${e instanceof Error ? e.message : String(e)}; point the agent at a smaller folder`); }
  }
  const decoyHome = input.decoyHome ? real(input.decoyHome) : undefined;
  const execAllow = uniq([...input.execPaths, ...input.execPaths.map(real), ...SHELLS.filter(p => fs.existsSync(p)), ...SHELLS.filter(p => fs.existsSync(p)).map(real)]).sort();

  const policy: ResolvedSandbox = {
    extensionDir: real(input.cwd), scratchDir: real(input.scratchDir), workspace: null,
    network: false, allowHosts: null, process: true, programs: [],
    readPaths, writePaths, execAllow, limits: sandboxLimits(env), home: homeDir,
    hideSecrets: true,
    ...(backend === "seatbelt" && decoyHome ? { decoyDir: decoyHome } : {}),
    ...(backend === "seatbelt" && input.denyTag ? { denyTag: input.denyTag, tagPaths: uniq([homeDir, ...(input.privatePaths ?? []).map(real)]) } : {}),
    ...(backend === "bwrap" && masks.length ? { masks } : {}),
    // Linux: decoys where the real home folder would be (it is absent from the sandbox anyway), so an absolute path finds one.
    ...(backend === "bwrap" ? { readOnlyRoot: true } : {}),
    ...(backend === "bwrap" && decoyHome ? { overlays: [{ kind: "tmpfs" as const, dest: homeDir }, ...DECOY_TOP_LEVEL.filter(t => fs.existsSync(path.join(decoyHome, t))).map(t => ({ kind: "bind" as const, source: path.join(decoyHome, t), dest: path.join(homeDir, t) }))] } : {}),
  };

  const childEnv: Record<string, string> = { ...input.env, TMPDIR: policy.scratchDir, ZERO_SANDBOX_ACTIVE: "1" };
  let argv = [...input.argv];
  let file: string; let args: string[];
  const proxyUrl = proxy ? `http://127.0.0.1:${backend === "bwrap" ? SHIM_PORT : proxy.port}` : undefined;
  if (proxyUrl) Object.assign(childEnv, { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl, all_proxy: proxyUrl, NODE_USE_ENV_PROXY: "1", NO_PROXY: "", no_proxy: "" });

  if (backend === "seatbelt") {
    const profile = seatbeltProfile(policy);
    const extra: string[] = [];
    [...input.execDirs, ...toolchains.dirs, ...(helperRoot ? [helperRoot] : [])].map(real).forEach((dir, i) => { profile.params[`XDIR${i}`] = dir; extra.push(`(allow process-exec (subpath (param "XDIR${i}")))`); });
    sockets.forEach((sock, i) => { profile.params[`SOCK${i}`] = sock; extra.push(`(allow network-outbound (remote unix-socket (path-literal (param "SOCK${i}"))))`); });
    if (proxy) extra.push(`(allow network-outbound (remote ip "localhost:${proxy.port}"))`);
    const withExtra = { profile: profile.profile + extra.join("\n") + "\n", params: profile.params };
    ({ file, args } = withLimits(status.seatbelt.path ?? "/usr/bin/sandbox-exec", [...seatbeltArgs(withExtra), ...argv], policy.limits));
  } else {
    if (proxy?.socketPath && proxyDir) argv = [input.helperNode!, path.join(proxyDir, EGRESS_SHIM_FILE), proxy.socketPath, String(SHIM_PORT), ...argv];
    const bw = bwrapArgs(policy, { cwd: policy.extensionDir });
    ({ file, args } = withLimits(status.bwrap.path ?? "bwrap", [...bw, ...argv], policy.limits));
  }

  // Armed last, right before the caller starts the agent: what the plan itself touched is not counted.
  const mountPoints = backend === "bwrap" && decoyHome ? [policy.extensionDir, ...readPaths, ...writePaths].filter(p => within(homeDir, p)).map(p => path.join(decoyHome, path.relative(homeDir, p))) : [];
  const snapshot: DecoySnapshot | undefined = decoyHome ? armDecoys(decoyHome, "~", mountPoints) : undefined;

  const net = hosts.length ? `network only to ${hosts.join(", ")} (through an allowlist proxy; programs that ignore HTTPS_PROXY get no network)` : "no network";
  const extras = [
    toolchains.dirs.length ? `toolchains ${toolchains.dirs.map(d => `~${d.slice(homeDir.length)}`).join(", ")} readable` : "",
    decoyHome ? "decoy credentials in HOME" : "",
  ].filter(Boolean);
  const describe = `${backend === "seatbelt" ? "macOS Seatbelt" : "Linux bubblewrap"}: ${net}; writes only to scratch${input.writePaths.length ? ` and ${input.writePaths.length} allowed path${input.writePaths.length === 1 ? "" : "s"}` : ""}; home folder hidden; .env and credential files hidden${extras.length ? `; ${extras.join("; ")}` : ""}`;
  return {
    ok: true, backend, file, args, env: childEnv, describe, toolchains: toolchains.dirs, masked: masks.map(m => m.path),
    blockedHosts: () => proxy?.blocked() ?? [],
    attempts: () => [...(proxy?.blocked() ?? []).map(dest => ({ kind: "blocked-egress" as const, target: dest })), ...(snapshot ? readDecoys(snapshot) : [])],
    cleanup: async () => { if (proxy) await proxy.close(); if (proxyDir) fs.rmSync(proxyDir, { recursive: true, force: true }); },
  };
}
