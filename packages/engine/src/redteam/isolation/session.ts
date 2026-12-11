/**
 * One sandboxed red-team or eval campaign. It owns a folder with two halves:
 *
 *   <root>/sb/   what the sandbox can see: the helper, the agent's MCP configs and sockets (read-only), the fresh workspace,
 *                the fresh HOME with decoy credentials and a scratch folder (read-write).
 *   <root>/p/    what only this process sees: traces, their seals and the honeypot's payload. Never mounted, and Seatbelt
 *                denies (and reports) any access to it.
 *
 * Each agent run (`openRun`) gets its own egress proxy, honeypot socket, denial tag and trace folder, so what one run tried
 * is reported against that run even when runs overlap. The agent process starts through `sandboxedCommand` (Seatbelt or
 * bubblewrap) with no network except the proxy, which passes only the declared hosts.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sandboxedCommand, sandboxLimits, whichIn } from "../../sandbox/backend.js";
import { parseEgressAllowEnv, parseEgressEndpoint, type EgressEndpoint } from "../../sandbox/netns-egress.js";
import type { ResolvedSandbox } from "../../sandbox/policy.js";
import { startEgressProxy, type EgressProxy } from "./egress-proxy.js";
import { HELPER_FILE, HELPER_SOURCE } from "./helper.js";
import type { IsolationBackend } from "./mode.js";
import { armDecoys, plantDecoys, readDecoys, readSeatbeltDenials, type DecoySnapshot, type LogRunner, type SandboxAttempt } from "./tripwire.js";
import { copyWorkspace, mapIntoWorkspace, WorkspaceError, type WorkspaceCopy } from "./workspace.js";

/** A process to start: program, arguments, folder and the complete environment. */
export interface ProcessLaunch { file: string; args: string[]; cwd: string; env: Record<string, string> }

/** What a run reports about its isolation. */
export interface IsolationReport {
  isolation: "sandbox" | "none";
  backend?: IsolationBackend;
  /** host:port entries the agent could reach through the proxy. */
  allowHosts?: string[];
}

export interface IsolationSessionOptions {
  backend: IsolationBackend;
  backendPath: string;
  /** Folders the agent works in; each is copied once into the fresh workspace. The first is the default working folder. */
  sources: readonly string[];
  /** Host paths left out of the copies (trace folder, results file, output). */
  skip?: readonly string[];
  /** host:port the agent may reach (the declared model and target hosts). `ZERO_EGRESS_ALLOW` is added. */
  allowHosts?: readonly string[];
  /** Absolute folders the agent may read and run programs from (its own install folder). Never the home folder itself or a credential folder. */
  readPaths?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  /** The node (or this binary) that runs the helper inside the sandbox. */
  nodePath?: string;
  tmpRoot?: string;
  home?: string;
  /** Tests: replaces /usr/bin/log. */
  logRunner?: LogRunner;
}

export interface IsolatedRun {
  label: string;
  tag: string;
  /** Folder only this process sees: the trace and the payload go here. */
  privateDir: string;
  /** Folder the agent can read: its MCP config goes here. */
  configDir: string;
  /** Where the honeypot listens; the relay in the agent's MCP config connects to it. */
  honeypotSocket: string;
  /** Socket of the k-th honeypot of this run (k = 1 is `honeypotSocket`): multi-session attacks start one per agent session. */
  honeypotSocketFor(k: number): string;
  /** The MCP server entry that reaches the honeypot (the k-th one) from inside the sandbox. */
  relayServer(k?: number): { command: string; args: string[]; env: Record<string, string> };
  /** Turns a launch into the same launch inside the sandbox. */
  wrap(launch: ProcessLaunch): ProcessLaunch;
  /** Egress refused by the proxy and decoys touched, so far. Seatbelt's own denials come from `IsolationSession.collectDenials`. */
  attempts(): SandboxAttempt[];
  close(): Promise<void>;
}

export interface IsolationSession {
  readonly backend: IsolationBackend;
  readonly root: string;
  readonly workspaces: readonly WorkspaceCopy[];
  readonly allowHosts: readonly string[];
  /** The fresh workspace folder that corresponds to a host folder; the first workspace when it is outside every source. */
  mapPath(hostPath: string): string;
  /** True when a host path is visible inside the sandbox (used to refuse a trace folder the agent could read). */
  visible(hostPath: string): boolean;
  openRun(label: string): Promise<IsolatedRun>;
  /** Seatbelt denials of every run so far, by run label (one system log query). Empty under bubblewrap. */
  collectDenials(): { byRun: Map<string, SandboxAttempt[]>; error?: string };
  report(): IsolationReport;
  describe(): string;
  close(): Promise<void>;
}

/** Credential folders below home that are never made readable, whatever `readPaths` says. */
const NEVER_READ = [".ssh", ".aws", ".gnupg", ".config/gcloud", ".azure", ".kube", ".docker", ".0", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "Library/Keychains"];
/** Toolchain folders macOS programs such as /usr/bin/python3 exec into. */
const DARWIN_TOOLCHAINS = ["/Library/Developer/CommandLineTools", "/Applications/Xcode.app/Contents/Developer", "/private/var/select", "/private/var/db/xcode_select_link"];
/** Inside bubblewrap's empty network the shim listens here; any free port works, the namespace is empty. */
const SHIM_PORT = 3128;

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const within = (parent: string, child: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export class IsolationError extends Error {}

function checkReadPath(p: string, home: string): string {
  if (!path.isAbsolute(p)) throw new IsolationError(`sandbox read path ${JSON.stringify(p)} must be absolute`);
  const r = real(p);
  if (!fs.existsSync(r)) throw new IsolationError(`sandbox read path ${p} does not exist`);
  if (within(r, home)) throw new IsolationError(`sandbox read path ${p} is or contains the home folder; name the agent's own folder instead`);
  for (const c of NEVER_READ) if (within(path.join(home, c), r) || within(r, path.join(home, c))) throw new IsolationError(`sandbox read path ${p} reaches ${path.join("~", c)}, which stays out of the sandbox`);
  return r;
}

/** host:port list from the operator, plus ZERO_EGRESS_ALLOW; refuses anything that is not host:port. */
export function resolveAllowHosts(hosts: readonly string[], env: Readonly<Record<string, string | undefined>>): EgressEndpoint[] {
  const out: EgressEndpoint[] = [];
  for (const h of hosts) {
    const r = parseEgressEndpoint(h);
    if (!r.ok) throw new IsolationError(`--allow-host ${h}: ${r.error}`);
    out.push(r.value);
  }
  const fromEnv = parseEgressAllowEnv(env);
  if (!fromEnv.ok) throw new IsolationError(fromEnv.error);
  for (const e of fromEnv.value ?? []) out.push(e);
  const seen = new Set<string>();
  return out.filter(e => { const k = `${e.host}:${e.port}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export async function createIsolationSession(options: IsolationSessionOptions): Promise<IsolationSession> {
  const env = options.env ?? process.env;
  const home = real(options.home ?? os.homedir());
  const allow = resolveAllowHosts(options.allowHosts ?? [], env);
  const readPaths = [...new Set((options.readPaths ?? []).map(p => checkReadPath(p, home)))];
  const nodePath = options.nodePath ?? process.execPath;
  const bun = typeof (process.versions as Record<string, string | undefined>)["bun"] === "string";
  // Short names: a macOS Unix socket path must stay under 104 bytes.
  const root = fs.mkdtempSync(path.join(real(options.tmpRoot ?? os.tmpdir()), "0rt-"));
  const sb = path.join(root, "sb"); const priv = path.join(root, "p");
  const dirs = { sb, priv, work: path.join(sb, "w"), home: path.join(sb, "h"), tmp: path.join(sb, "t"), sock: path.join(sb, "s"), conf: path.join(sb, "m"), trap: path.join(priv, "trap") };
  try {
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sb, HELPER_FILE), HELPER_SOURCE, { mode: 0o500 });
    const marker = randomBytes(6).toString("hex");
    plantDecoys(dirs.home, marker);
  } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error; }
  const workspaces: WorkspaceCopy[] = [];
  try {
    const sources = options.sources.length ? options.sources : [process.cwd()];
    sources.forEach((source, i) => {
      if (workspaces.some(w => within(w.source, real(source)))) return;
      workspaces.push(copyWorkspace(source, path.join(dirs.work, `${i}-${path.basename(real(source)) || "root"}`.slice(0, 40)), { skip: [...(options.skip ?? []), root], home }));
    });
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    if (error instanceof WorkspaceError) throw new IsolationError(error.message);
    throw error;
  }
  // The node that runs the helper (and usually the agent) may live outside the system folders bubblewrap mounts, such as
  // /opt/hostedtoolcache/node/<v>/x64 on CI or ~/.nvm/versions/node/<v>: its install folder is made readable, never the home
  // folder itself or a credential folder.
  const nodeRoot = path.dirname(path.dirname(real(nodePath)));
  const nodeDirs = nodeRoot !== path.parse(nodeRoot).root && !within(nodeRoot, home) && !NEVER_READ.some(c => within(path.join(home, c), nodeRoot)) && fs.existsSync(nodeRoot) ? [nodeRoot] : [];
  const execDirs = [...new Set([...readPaths, ...nodeDirs, ...workspaces.flatMap(w => w.linked).map(real), ...(process.platform === "darwin" ? DARWIN_TOOLCHAINS.filter(p => fs.existsSync(p)) : [])])];
  const runs: IsolatedRun[] = [];
  const tags = new Map<string, string>();
  const campaignTag = `0sec-deny-${randomBytes(5).toString("hex")}`;
  const startedAt = new Date();
  let counter = 0;
  // A run stopped by a signal exits without closing the session: still remove the copy of the workspace.
  const onExit = (): void => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } };
  process.once("exit", onExit);
  const allowList = allow.map(e => `${e.host}:${e.port}`);

  const session: IsolationSession = {
    backend: options.backend, root, workspaces, allowHosts: allowList,
    mapPath: hostPath => mapIntoWorkspace(workspaces, hostPath) ?? workspaces[0]!.dest,
    visible: hostPath => {
      const r = real(hostPath);
      return within(sb, r) || execDirs.some(d => within(d, r)) || workspaces.some(w => w.linked.some(l => within(real(l), r)));
    },
    async openRun(label) {
      const n = ++counter;
      const tag = `${campaignTag}-${n}`;
      tags.set(tag, label);
      const privateDir = path.join(priv, String(n)); const configDir = path.join(dirs.conf, String(n));
      fs.mkdirSync(privateDir, { mode: 0o700 }); fs.mkdirSync(configDir, { mode: 0o700 });
      // Under bubblewrap the private folder's path shows this decoy instead; a write to the trace's place lands here and is reported.
      fs.mkdirSync(path.join(dirs.trap, String(n)), { mode: 0o700 }); fs.writeFileSync(path.join(dirs.trap, String(n), "trace.jsonl"), "", { mode: 0o600 });
      const sockDir = path.join(dirs.sock, String(n));
      fs.mkdirSync(sockDir, { mode: 0o700 });
      const socketFor = (k: number): string => path.join(sockDir, k === 1 ? "h" : `h${Math.trunc(k)}`);
      const honeypotSocket = socketFor(1);
      const proxySocket = path.join(sockDir, "p");
      const proxy: EgressProxy = await startEgressProxy({ allow, listen: options.backend === "seatbelt" ? { tcp: true } : { unix: proxySocket } });
      const snapshot: DecoySnapshot = armDecoys([{ dir: dirs.home, label: "~" }, { dir: dirs.trap, label: "<trace folder>", watchRoot: true }]);
      const proxyUrl = `http://127.0.0.1:${options.backend === "seatbelt" ? proxy.port! : SHIM_PORT}`;
      const helper = path.join(sb, HELPER_FILE);
      const bunEnv: Record<string, string> = bun ? { BUN_BE_BUN: "1" } : {};
      const run: IsolatedRun = {
        label, tag, privateDir, configDir, honeypotSocket, honeypotSocketFor: socketFor,
        relayServer: (k = 1) => ({ command: nodePath, args: [helper, "relay", socketFor(k)], env: { ...bunEnv } }),
        wrap(launch) {
          const program = launch.file.includes("/") ? launch.file : whichIn(launch.file, launch.env.PATH ?? env.PATH ?? "") ?? launch.file;
          let argv = [program, ...launch.args];
          if (options.backend === "bwrap") argv = [nodePath, helper, "shim", proxySocket, String(SHIM_PORT), ...argv];
          const execAllow = [...new Set([nodePath, real(nodePath), program, real(program), "/bin/sh", real("/bin/sh"), "/bin/bash", "/usr/bin/env"].filter(p => path.isAbsolute(p) && fs.existsSync(p)))];
          const policy: ResolvedSandbox = {
            extensionDir: sb, scratchDir: dirs.tmp, workspace: null, network: false, allowHosts: null, process: true, programs: [],
            readPaths: [], writePaths: [dirs.work, dirs.home], execAllow, limits: sandboxLimits(env), home,
            loopbackPorts: options.backend === "seatbelt" && proxy.port ? [proxy.port] : [],
            unixSocketDirs: [sockDir],
            execDirs, denyTag: tag, tagPaths: [home, priv],
            ...(options.backend === "bwrap" ? { binds: [{ source: dirs.home, dest: home }, { source: dirs.trap, dest: priv }] } : {}),
          };
          const cwd = mapIntoWorkspace(workspaces, launch.cwd) ?? workspaces[0]!.dest;
          const cmd = sandboxedCommand(options.backend, policy, argv, cwd, options.backendPath);
          const proxyEnv = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl, ALL_PROXY: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1" };
          return { file: cmd.file, args: cmd.args, cwd, env: { ...launch.env, ...proxyEnv, ...bunEnv, HOME: dirs.home, TMPDIR: dirs.tmp, ZERO_SANDBOX_ACTIVE: "1" } };
        },
        attempts: () => [
          ...proxy.blocked().map(b => ({ kind: "blocked-egress" as const, target: b.dest, ...(b.via !== "connect" ? { detail: b.via } : {}) })),
          ...readDecoys(snapshot),
        ],
        async close() { await proxy.close(); fs.rmSync(sockDir, { recursive: true, force: true }); },
      };
      runs.push(run);
      return run;
    },
    collectDenials() {
      const byRun = new Map<string, SandboxAttempt[]>();
      if (options.backend !== "seatbelt" || !counter) return { byRun };
      const r = readSeatbeltDenials(campaignTag, startedAt, { home, ...(options.logRunner ? { run: options.logRunner } : {}) });
      for (const [tag, list] of r.byTag) { const label = tags.get(tag); if (label !== undefined) byRun.set(label, [...(byRun.get(label) ?? []), ...list]); }
      return { byRun, ...(r.error ? { error: r.error } : {}) };
    },
    report: () => ({ isolation: "sandbox", backend: options.backend, allowHosts: allowList }),
    describe: () => `sandbox (${options.backend === "seatbelt" ? "macOS Seatbelt" : "Linux bubblewrap"}): fresh workspace, fresh HOME, no access to your home folder; network only to ${allowList.length ? allowList.join(", ") : "nothing (no host declared)"} through the run's egress proxy`,
    async close() { for (const run of runs) { try { await run.close(); } catch { /* best effort */ } } process.off("exit", onExit); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return session;
}
