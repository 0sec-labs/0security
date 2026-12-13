/**
 * Picks the OS sandbox backend, honours `ZERO_SANDBOX`, and turns "run this program" into "run it inside the sandbox".
 *
 *   ZERO_SANDBOX=auto     (default) sandbox an extension that declares a `sandbox` block; say so when none is available.
 *   ZERO_SANDBOX=require  sandbox every extension process (an extension with no block gets the strictest defaults);
 *                         refuse to run when no backend works.
 *   ZERO_SANDBOX=off      run as before, no sandbox.
 *
 * Backends: macOS `sandbox-exec` (Seatbelt, deprecated by Apple but present), Linux `bwrap`, and on Windows a per-run
 * AppContainer inside a Job Object (windows.ts). Nothing here claims more
 * than the generated profile and arguments do; see the tests for what was observed.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diag } from "../diagnostics/channel.js";
import { bwrapArgs } from "./bwrap.js";
import { DEFAULT_DECL, describeSandbox, networkAllowHosts, resolveSandbox, WORKSPACE_TOKEN, type ResolvedSandbox, type SandboxDecl } from "./policy.js";
import { createEgressNetns, egressDefaultOff, endpointsFromHosts, formatResolvedEgress, parseEgressAllowEnv, resolveAgentRunEgressPolicy, type BlockedEgressAttempt, type CreateEgressNetnsOptions } from "./netns-egress.js";
import { detectNodePermission, isNodeProgram, nodePermissionArgs, type NodePermissionSupport } from "./node-permission.js";
import { resolveLaunch } from "./launcher.js";
import { seatbeltArgs, seatbeltProfile } from "./seatbelt.js";
import { windowsJournalDir, windowsProbeArgs, windowsSandboxArgs } from "./windows.js";
import { sweepStaleAppContainers } from "./windows-sweep.js";

export type SandboxMode = "auto" | "require" | "off";
export type SandboxBackend = "seatbelt" | "bwrap" | "windows";

export function sandboxMode(env: Readonly<Record<string, string | undefined>> = process.env): { ok: true; mode: SandboxMode } | { ok: false; error: string } {
  const raw = env.ZERO_SANDBOX?.trim().toLowerCase();
  if (!raw) return { ok: true, mode: "auto" };
  if (raw === "auto" || raw === "require" || raw === "off") return { ok: true, mode: raw };
  return { ok: false, error: `ZERO_SANDBOX=${JSON.stringify(env.ZERO_SANDBOX)} is not valid: use auto, require or off` };
}

export interface ToolStatus { present: boolean; path?: string; usable?: boolean; detail: string }
export interface SandboxStatus {
  platform: NodeJS.Platform;
  seatbelt: ToolStatus; bwrap: ToolStatus; windows?: ToolStatus; docker: ToolStatus;
  /** The backend a run would use here, or null with the reason. */
  backend: SandboxBackend | null;
  reason: string;
}

export interface DetectHost {
  platform: NodeJS.Platform;
  pathEnv: string;
  exists(file: string): boolean;
  /** Runs a tiny program under the tool and reports whether it worked. */
  probe(file: string, args: string[], timeoutMs?: number): { ok: boolean; detail: string };
}

const defaultHost = (env: Readonly<Record<string, string | undefined>>): DetectHost => ({
  platform: process.platform,
  pathEnv: env.PATH ?? "",
  exists: f => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } },
  probe(file, args, timeoutMs = 4000) {
    const r = spawnSync(file, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0) return { ok: true, detail: "works" };
    return { ok: false, detail: (r.stderr || r.error?.message || `exit ${r.status}`).toString().trim().split("\n")[0]?.slice(0, 140) || "failed" };
  },
});

export function whichIn(name: string, pathEnv: string, exists: (f: string) => boolean = f => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } }): string | null {
  // Windows starts `node` as node.exe: try the PATHEXT extensions first, then the bare name.
  const exts = process.platform === "win32" ? [...(process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean), ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) { if (!dir || !path.isAbsolute(dir)) continue; for (const ext of exts) { const f = path.join(dir, name + ext); if (exists(f)) return f; } }
  return null;
}

let cached: SandboxStatus | undefined;
let windowsSwept = false;
/** What this machine offers. Probes once per process (a probe starts a tiny program under the tool). */
export function detectSandbox(host?: DetectHost, env: Readonly<Record<string, string | undefined>> = process.env): SandboxStatus {
  if (!host && cached) return cached;
  const h = host ?? defaultHost(env);
  const missing = (detail: string): ToolStatus => ({ present: false, detail });
  let seatbelt = missing(h.platform === "darwin" ? "sandbox-exec not found" : "macOS only");
  if (h.platform === "darwin" && h.exists("/usr/bin/sandbox-exec")) {
    const r = h.probe("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]);
    seatbelt = { present: true, path: "/usr/bin/sandbox-exec", usable: r.ok, detail: r.ok ? "works (deprecated by Apple, still shipped)" : `present but not usable here: ${r.detail}` };
  }
  let bwrap = missing(h.platform === "linux" ? "bwrap not found in PATH" : "Linux only");
  const bwrapPath = h.platform === "linux" ? whichIn("bwrap", h.pathEnv, h.exists) : null;
  if (bwrapPath) {
    const truth = ["/usr/bin/true", "/bin/true"].find(f => h.exists(f));
    const r = truth ? h.probe(bwrapPath, ["--ro-bind", "/", "/", "--unshare-all", "--cap-drop", "ALL", "--proc", "/proc", "--dev", "/dev", truth]) : { ok: false, detail: "no true binary to probe with" };
    bwrap = { present: true, path: bwrapPath, usable: r.ok, detail: r.ok ? "works" : `present but not usable here (bwrap needs unprivileged user namespaces and a /proc mount): ${r.detail}` };
  }
  let windows = missing(h.platform === "win32" ? "Windows: powershell.exe not found" : "Windows only");
  const systemPs = path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const psPath = h.platform === "win32" && h.exists(systemPs) ? systemPs : null;
  if (psPath) {
    // Compiling the probe's C# takes seconds on a cold machine.
    const r = h.probe(psPath, windowsProbeArgs(), 30_000);
    windows = { present: true, path: psPath, usable: r.ok, detail: r.ok ? "works (AppContainer: file and network isolation; Job Object: kill-on-close, process and memory limits)" : `Windows: powershell.exe is present but this machine cannot run an AppContainer sandbox: ${r.detail}` };
  }
  const dockerPath = whichIn("docker", h.pathEnv, h.exists);
  const docker: ToolStatus = dockerPath ? { present: true, path: dockerPath, detail: "found (0 does not use it for extensions)" } : missing("docker not found");
  const backend: SandboxBackend | null = seatbelt.usable ? "seatbelt" : bwrap.usable ? "bwrap" : windows.usable ? "windows" : null;
  const reason = backend ? "" : h.platform === "win32" ? windows.detail : h.platform === "darwin" ? seatbelt.detail : h.platform === "linux" ? bwrap.detail : `no sandbox backend for ${h.platform}`;
  const status: SandboxStatus = { platform: h.platform, seatbelt, bwrap, windows, docker, backend, reason };
  if (!host) cached = status;
  return status;
}
/** Forget the probe result (tests). */
export const resetSandboxDetection = (): void => { cached = undefined; };

const positiveInt = (raw: string | undefined, max: number): number | undefined => { const n = Number(raw); return raw && Number.isInteger(n) && n > 0 && n <= max ? n : undefined; };
/** Optional limits from the environment. CPU seconds work on macOS, Linux and Windows (Job Object); the memory limit only on Linux (macOS does not enforce it). */
export function sandboxLimits(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): ResolvedSandbox["limits"] {
  const cpuSeconds = positiveInt(env.ZERO_SANDBOX_CPU_SECONDS, 86_400);
  const memoryMb = platform === "linux" ? positiveInt(env.ZERO_SANDBOX_MEMORY_MB, 1_048_576) : undefined;
  return { ...(cpuSeconds ? { cpuSeconds } : {}), ...(memoryMb ? { memoryMb } : {}) };
}

/** Wrap a program in a `ulimit` step that runs OUTSIDE the sandbox, so the sandboxed program inherits the limits. */
export function withLimits(file: string, args: readonly string[], limits: ResolvedSandbox["limits"]): { file: string; args: string[] } {
  if (!limits.cpuSeconds && !limits.memoryMb) return { file, args: [...args] };
  const script = 'if [ "$1" != 0 ]; then ulimit -t "$1" || exit 126; fi; if [ "$2" != 0 ]; then ulimit -v "$(( $2 * 1024 ))" || exit 126; fi; shift 2; exec "$@"';
  return { file: "/bin/sh", args: ["-c", script, "sh", String(limits.cpuSeconds ?? 0), String(limits.memoryMb ?? 0), file, ...args] };
}

/** The file and arguments that run `argv` inside the policy on `backend`. */
export function sandboxedCommand(backend: SandboxBackend, policy: ResolvedSandbox, argv: readonly string[], cwd: string, backendPath?: string): { file: string; args: string[] } {
  if (backend === "windows") {
    const defaultPs = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return { file: backendPath ?? defaultPs, args: windowsSandboxArgs(policy, argv, { cwd }) };
  }
  const inner = backend === "seatbelt"
    ? { file: backendPath ?? "/usr/bin/sandbox-exec", args: [...seatbeltArgs(seatbeltProfile(policy)), ...argv] }
    : { file: backendPath ?? "bwrap", args: [...bwrapArgs(policy, { cwd }), ...argv] };
  return withLimits(inner.file, inner.args, policy.limits);
}

export interface SandboxRequest {
  /** The extension's declaration, or null when its manifest has no `sandbox` block. */
  decl: SandboxDecl | null;
  extensionDir: string;
  /** The folder the operator is working in. Visible only when the declaration names it. */
  workspace: string | null;
  /** Program and arguments, no shell. The first item is made absolute using PATH from `env`. */
  argv: readonly string[];
  /** Interpreter names the policy may start (the trusted interpreter set). */
  interpreters: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  /** For messages: "script scripts/run.sh of extension x". */
  label: string;
}

export type SandboxPlan =
  | { kind: "sandboxed"; file: string; args: string[]; cwd: string; env: Record<string, string>; status: string; cleanup(): void; readBlockedAttempts?(): BlockedEgressAttempt[] }
  | { kind: "unsandboxed"; status: string }
  | { kind: "refused"; error: string };

export interface PlanOptions {
  env?: Readonly<Record<string, string | undefined>>;
  status?: SandboxStatus;
  scratchRoot?: string;
  nodeSupport?: NodePermissionSupport;
  /**
   * Agent-run egress. When set, a process with network on and no `network.hosts` gets the gateway-only
   * default (or `ZERO_EGRESS_ALLOW`). The URL must come from operator config, never from repository content.
   */
  agentRun?: { gatewayUrl: string };
  /** Test/observer hook called before netns teardown when blocked egress attempts were logged. */
  onBlockedEgress?: (blocked: BlockedEgressAttempt[]) => void;
  /** Injected netns dependencies for unit tests. */
  netnsDeps?: Partial<Pick<CreateEgressNetnsOptions, "probe" | "exec" | "bins" | "resolve" | "kernelLog" | "ids" | "sweep">>;
}

/** ZERO_SANDBOX_NODE_PERMISSION=off leaves node's permission flags out (an extension that needs a native addon, for example). */
const nodePermissionWanted = (env: Readonly<Record<string, string | undefined>>): boolean => env.ZERO_SANDBOX_NODE_PERMISSION?.trim().toLowerCase() !== "off";

/** Flags that would widen or replace node's own permissions. Quotes in NODE_OPTIONS are ignored. `--require` and `--import` are allowed: node applies its permissions before it loads them. */
const NODE_WIDENING_FLAG = /^["']?--(?:allow[-_]|no[-_](?:experimental[-_])?permission|env[-_]file|(?:no[-_])?experimental[-_]config[-_]file|(?:no[-_])?experimental[-_]default[-_]config[-_]file|config[-_]file)/i;
/** Variables that make the system loader put code into a process before node starts. */
const LOADER_ENV = /^(?:LD_|DYLD_)/i;

const resolveProgram = (name: string, pathEnv: string): string => (name.includes("/") ? name : whichIn(name, pathEnv) ?? name);

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };

export function planSandbox(req: SandboxRequest, options: PlanOptions = {}): SandboxPlan {
  const env = options.env ?? process.env;
  const m = sandboxMode(env);
  if (!m.ok) return { kind: "refused", error: m.error };
  // An allowlist asked for by the manifest or by ZERO_EGRESS_ALLOW is never traded for an unrestricted run: every path
  // that would start the process without the Linux netns enforcer refuses instead.
  const envAllow = parseEgressAllowEnv(env);
  if (!envAllow.ok) return { kind: "refused", error: envAllow.error };
  const declHosts = networkAllowHosts((req.decl ?? DEFAULT_DECL).network);
  const declNetwork = (req.decl ?? DEFAULT_DECL).network;
  // ZERO_EGRESS_DEFAULT=off is the operator's opt-out of the agent-run gateway-only default. It is read from the host
  // environment passed here only, never from repository config or the guest.
  const agentGatewayDefault = Boolean(options.agentRun && declNetwork === true && !egressDefaultOff(env));
  const allowlistAsked = declHosts !== null ? "the extension declares network.hosts"
    : envAllow.value ? "ZERO_EGRESS_ALLOW is set"
    : agentGatewayDefault ? "the agent-run default is gateway-only egress"
    : "";
  const escapeHatches = agentGatewayDefault && declHosts === null && !envAllow.value
    ? " This default applies because a model gateway base URL is configured and this process declares network: true. To proceed, set ZERO_EGRESS_ALLOW=host:port,... (an explicit list; it also needs a Linux network namespace) or set ZERO_EGRESS_DEFAULT=off in the host environment to run with the full network as before."
    : "";
  const noEnforcer = (why: string): SandboxPlan => ({ kind: "refused", error: `cannot start ${req.label}: ${allowlistAsked} (a network host allowlist), but ${why}. Refusing instead of running with the full network.${escapeHatches}` });
  if (m.mode === "off") return allowlistAsked ? noEnforcer("ZERO_SANDBOX=off applies no sandbox") : { kind: "unsandboxed", status: "sandbox: not applied (ZERO_SANDBOX=off)" };
  if (!req.decl && m.mode === "auto") return allowlistAsked ? noEnforcer("the extension has no sandbox block, so nothing would enforce it") : { kind: "unsandboxed", status: `sandbox: not applied (${req.label} declares no sandbox block; set ZERO_SANDBOX=require to sandbox it with the strict defaults)` };
  const detected = options.status ?? detectSandbox(undefined, env);
  // The Windows AppContainer limits files and network, and the Job Object limits child processes, but nothing
  // limits which programs a process with `process` may start, so a declared `programs` list would be unenforced.
  if (detected.backend === "windows" && (req.decl ?? DEFAULT_DECL).programs.length > 0) {
    return { kind: "refused", error: `cannot start ${req.label}: it declares programs it may start, but the Windows sandbox cannot limit which programs start. Refusing instead of running with an unenforced program list.` };
  }
  if (allowlistAsked && detected.backend !== "bwrap") {
    return noEnforcer(
      detected.backend === "seatbelt" ? "macOS Seatbelt only supports network on or off; the allowlist needs Linux bubblewrap with a network namespace"
        : detected.backend === "windows" ? "the Windows AppContainer only supports network on or off; the allowlist needs Linux bubblewrap with a network namespace"
        : `no sandbox backend is available (${detected.reason}); node's permission layer cannot enforce a host list`,
    );
  }
  const pathEnv = req.env.PATH ?? process.env.PATH ?? "";
  const rawProgram = resolveProgram(req.argv[0] ?? "", pathEnv);
  // Look through `env`, and refuse launchers that could hide node, so the node layer is applied or the run is refused (see launcher.ts).
  const launch = nodePermissionWanted(env) && req.argv[0]
    ? resolveLaunch(req.argv, req.env, { resolve: resolveProgram, real, isNode: p => path.isAbsolute(p) && isNodeProgram(p, real(p)) }, req.label)
    : undefined;
  if (launch && !launch.ok) return { kind: "refused", error: launch.error };
  const usesEnvNode = Boolean(launch?.ok && launch.unwrapped);
  const program = usesEnvNode && launch?.ok ? launch.program : rawProgram;
  const programArgs = usesEnvNode && launch?.ok ? launch.args : req.argv.slice(1);
  const childEnv: Record<string, string> = usesEnvNode && launch?.ok ? launch.env : { ...req.env };
  // Node's permission model: a layer for programs started with node, and the only one where no OS sandbox works.
  const nodeSupport = nodePermissionWanted(env) && program && path.isAbsolute(program) && isNodeProgram(program, real(program)) ? (options.nodeSupport ?? detectNodePermission(program)) : undefined;
  if (!detected.backend) {
    const nodeOnly = nodeSupport?.supported === true;
    // require means every declared limit is enforced. Node's model cannot enforce "no network" or a host allowlist, so it only stands in when the network is fully on.
    if (m.mode === "require" && !(nodeOnly && declNetwork === true)) return { kind: "refused", error: `ZERO_SANDBOX=require but no sandbox is available (${detected.reason}). Run \`0security doctor\` to see what is missing, or set ZERO_SANDBOX=auto to run without one.` };
    if (!nodeOnly) return { kind: "unsandboxed", status: `sandbox: not available (${detected.reason}); ran without it` };
  }
  const decl = req.decl ?? DEFAULT_DECL;
  const usesWorkspace = [...decl.readPaths, ...decl.writePaths].includes(WORKSPACE_TOKEN);
  const workspace = usesWorkspace ? req.workspace : null;
  if (!req.argv[0] || !path.isAbsolute(program)) return { kind: "refused", error: `cannot start ${req.label} in a sandbox: ${req.argv[0] ?? "(nothing)"} was not found in PATH` };
  const decl0 = req.decl ?? DEFAULT_DECL;
  // Per-binary allowlist: each declared name must resolve to a program on PATH, or the run is refused (fail closed).
  const namedPaths: string[] = [];
  for (const name of decl0.programs) {
    const p = whichIn(name, pathEnv);
    if (!p) return { kind: "refused", error: `cannot start ${req.label} in a sandbox: it declares the program ${JSON.stringify(name)}, which was not found in PATH` };
    namedPaths.push(p, real(p));
  }
  if (!detected.backend && decl0.programs.length && nodeSupport?.supported) return { kind: "refused", error: `cannot start ${req.label} in a sandbox: it declares programs it may start, and node's permission layer cannot limit which programs start. That needs an OS sandbox (macOS Seatbelt or Linux bubblewrap)` };
  const interpreterPaths = req.interpreters.flatMap(n => { const p = whichIn(n, pathEnv); return p ? [p, real(p)] : []; });
  const execAllow = [program, real(program), ...interpreterPaths, ...namedPaths, "/usr/bin/env", real("/usr/bin/env"), "/bin/sh", real("/bin/sh"), "/bin/bash", real("/bin/bash")].filter(p => fs.existsSync(p));

  let scratch: string;
  try { scratch = fs.mkdtempSync(path.join(real(options.scratchRoot ?? os.tmpdir()), "0-sandbox-")); } catch (e) { return { kind: "refused", error: `cannot create a scratch folder for ${req.label}: ${e instanceof Error ? e.message : String(e)}` }; }
  let cleanup = (): void => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } };
  const resolved = resolveSandbox({ decl, extensionDir: req.extensionDir, scratchDir: scratch, workspace, execAllow, limits: sandboxLimits(env) });
  if (!resolved.ok) { cleanup(); return { kind: "refused", error: `cannot sandbox ${req.label}: ${resolved.error}` }; }
  const policy = resolved.value;
  const cwd = usesWorkspace && policy.workspace ? policy.workspace : policy.extensionDir;
  const backendPath = detected.backend === "seatbelt" ? detected.seatbelt.path : detected.backend === "windows" ? detected.windows?.path ?? undefined : detected.bwrap.path;
  let argv = [program, ...programArgs];
  let nodeNote = "";
  if (nodeSupport?.supported) {
    const flags = nodePermissionArgs(policy, nodeSupport);
    if (flags.ok) {
      // Flags that widen node's own permissions would win over ours, from the arguments, an env file or NODE_OPTIONS: refuse them.
      const widens = programArgs.find(arg => NODE_WIDENING_FLAG.test(arg)) ?? Object.entries(childEnv).filter(([k]) => /^NODE_OPTIONS$/i.test(k)).flatMap(([, v]) => v.split(/\s+/)).find(arg => NODE_WIDENING_FLAG.test(arg));
      if (widens) { cleanup(); return { kind: "refused", error: `cannot start ${req.label} in a sandbox: ${widens.slice(0, 60)} would change node's permissions` }; }
      const loader = Object.keys(childEnv).find(k => LOADER_ENV.test(k));
      if (loader) { cleanup(); return { kind: "refused", error: `cannot start ${req.label} in a sandbox: ${loader} would load code into node before its permissions apply` }; }
      argv = [program, ...flags.args, ...programArgs]; nodeNote = `${nodeSupport.flag}: folders, child programs, workers`; }
    else if (!detected.backend) { cleanup(); return { kind: "unsandboxed", status: `sandbox: not available (${detected.reason}; ${flags.error}); ran without it` }; }
  }
  const limitNote = policy.limits.cpuSeconds || policy.limits.memoryMb ? `, limits ${[policy.limits.cpuSeconds ? `${policy.limits.cpuSeconds}s cpu` : "", policy.limits.memoryMb ? `${policy.limits.memoryMb} MB memory` : ""].filter(Boolean).join(" ")}` : "";

  // Operator allowlist (ZERO_EGRESS_ALLOW) narrows a full network declaration; it never widens a tighter host list from the manifest.
  // An agent run without a host list defaults to the model gateway only (issue #819).
  let allowHosts = policy.allowHosts;
  let defaultApplied = false;
  if (allowHosts === null && policy.network && agentGatewayDefault) {
    defaultApplied = true;
    const agentEgress = resolveAgentRunEgressPolicy({ gatewayUrl: options.agentRun!.gatewayUrl, env });
    if (!agentEgress.ok) { cleanup(); return { kind: "refused", error: `cannot start ${req.label}: ${agentEgress.error}` }; }
    allowHosts = agentEgress.value.endpoints.map(e => `${e.host}:${e.port}`);
  } else if (allowHosts === null && policy.network && envAllow.value) {
    allowHosts = envAllow.value.map(e => `${e.host}:${e.port}`);
  } else if (allowHosts && envAllow.value) {
    const envSet = new Set(envAllow.value.map(e => `${e.host}:${e.port}`));
    allowHosts = allowHosts.filter(h => envSet.has(h));
  }
  const policyForRun: ResolvedSandbox = allowHosts === policy.allowHosts ? policy : { ...policy, allowHosts, network: true };

  if (allowHosts) {
    // Host allowlists need a Linux netns; Seatbelt and node --permission cannot enforce them.
    if (detected.backend === "seatbelt" || !detected.backend) {
      cleanup();
      return { kind: "refused", error: `cannot start ${req.label} with a network host allowlist: that needs a Linux network namespace (bubblewrap + ip/iptables). ${detected.backend === "seatbelt" ? "macOS Seatbelt only supports network on or off" : detected.reason}.${escapeHatches}` };
    }
  }

  if (!detected.backend) {
    const alone = withLimits(argv[0]!, argv.slice(1), policy.limits);
    return { kind: "sandboxed", ...alone, cwd, env: { ...childEnv, TMPDIR: scratch, ZERO_SANDBOX_ACTIVE: "1" }, status: `sandbox: applied (${nodeNote}; writes only to a scratch folder${policy.writePaths.length ? " and declared paths" : ""}; the network is NOT restricted by this layer${limitNote})`, cleanup };
  }
  let cmd: { file: string; args: string[] };
  try {
    cmd = sandboxedCommand(detected.backend, policyForRun, argv, cwd, backendPath);
  } catch (e) {
    cleanup();
    return { kind: "refused", error: `cannot sandbox ${req.label}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (detected.backend === "windows" && backendPath) {
    // A launcher the host killed cannot clean up after itself: finish its work at the first run of this process and after every run.
    const sweep = (): void => {
      try {
        const res = sweepStaleAppContainers({ journalDir: windowsJournalDir(), powershell: backendPath });
        if (res.stderr.trim()) diag.warn("windows_sandbox_sweep", "cleaning up a killed Windows sandbox run did not finish; the next run retries it", { stderr: res.stderr.trim().slice(0, 2000) });
      } catch { /* best effort */ }
    };
    if (!windowsSwept) { windowsSwept = true; sweep(); }
    const removeScratch = cleanup;
    cleanup = (): void => { removeScratch(); sweep(); };
  }
  let netNote = "";
  let readBlockedAttempts: (() => BlockedEgressAttempt[]) | undefined;
  if (allowHosts) {
    const endpoints = endpointsFromHosts(allowHosts);
    if (!endpoints.ok) { cleanup(); return { kind: "refused", error: `cannot start ${req.label}: ${endpoints.error}` }; }
    const netns = createEgressNetns({ endpoints: endpoints.value, env, ...options.netnsDeps });
    if (!netns.ok) { cleanup(); return { kind: "refused", error: `cannot start ${req.label} with a network host allowlist: ${netns.error}.${escapeHatches}` }; }
    const wrapped = netns.value.wrap(cmd.file, cmd.args);
    cmd = wrapped;
    readBlockedAttempts = () => netns.value.readBlockedAttempts();
    let blockedReported = false;
    const prevCleanup = cleanup;
    cleanup = (): void => {
      if (!blockedReported) {
        blockedReported = true;
        try {
          const blocked = netns.value.readBlockedAttempts();
          if (blocked.length > 0) {
            const counts = new Map<string, number>();
            for (const b of blocked) counts.set(b.dest, (counts.get(b.dest) ?? 0) + 1);
            const summary = [...counts.entries()].map(([d, n]) => (n > 1 ? `${d} (${n}x)` : d)).join(", ");
            diag.warn("egress_blocked", `${req.label} blocked outbound connection(s) to ${summary}`, { label: req.label, netns: netns.value.name, blocked });
            options.onBlockedEgress?.(blocked);
          }
        } catch { /* best effort */ }
      }
      try { netns.value.destroy(); } catch { /* best effort */ }
      prevCleanup();
    };
    netNote = `; egress netns ${netns.value.name}, TCP only to ${formatResolvedEgress(netns.value.allowed)}`;
    // A connection to any other host is dropped silently (the kernel log has a LOG line). Name the allowlist so a failure can be traced to it.
    if (defaultApplied) netNote += "; agent-run default: only the model gateway is reachable, so a connection to any other host fails (ZERO_EGRESS_ALLOW=host:port,... widens it, ZERO_EGRESS_DEFAULT=off restores the full network)";
  }
  return { kind: "sandboxed", ...cmd, cwd, env: { ...childEnv, TMPDIR: scratch, ZERO_SANDBOX_ACTIVE: "1", ...(allowHosts ? { ZERO_SANDBOX_EGRESS: allowHosts.join(",") } : {}) }, status: `sandbox: applied (${describeSandbox(detected.backend, policyForRun)}${nodeNote ? `; ${nodeNote}` : ""}${limitNote}${netNote})`, ...(readBlockedAttempts ? { readBlockedAttempts } : {}), cleanup };
}
