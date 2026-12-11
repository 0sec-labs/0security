/**
 * The sandbox an agent under red-team test runs in. Unlike an extension, the agent is the operator's own program with an
 * arbitrary layout, so the policy is built from absolute paths the caller names, not from a manifest.
 *
 * What it enforces (macOS Seatbelt, Linux bubblewrap; there is no Windows backend for this):
 * - Files: read and run the agent's folder; read the few files the run needs (the MCP config, the relay script, the relay's
 *   interpreter); write only to a scratch folder and the paths the caller lists. The user's home is invisible (macOS) or absent
 *   (Linux), so ~/.ssh and other credentials cannot be read.
 * - Network: none, except (a) the honeypot's Unix socket, and (b) the operator's host allowlist: on Linux through a network
 *   namespace with iptables (needs root or sudo), on macOS through a loopback CONNECT proxy, the only TCP port the profile allows.
 * - The trace the verdict is computed from is written by the caller's process, outside every path the agent can write.
 *
 * It is a guard rail for an agent you are testing, not a container for hostile code: Seatbelt is deprecated by Apple, and both
 * backends share the kernel with the host.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bwrapArgs } from "./bwrap.js";
import { detectSandbox, sandboxLimits, withLimits, type SandboxBackend, type SandboxStatus } from "./backend.js";
import { startConnectProxy, parseProxyAllowlist, type ConnectProxy } from "./connect-proxy.js";
import { createEgressNetns, endpointsFromHosts, type CreateEgressNetnsOptions } from "./netns-egress.js";
import type { ResolvedSandbox } from "./policy.js";
import { seatbeltArgs, seatbeltProfile } from "./seatbelt.js";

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
}

export type AgentSandboxPlan =
  | { ok: true; backend: SandboxBackend; file: string; args: string[]; env: Record<string, string>; describe: string; blockedHosts(): string[]; cleanup(): Promise<void> }
  | { ok: false; error: string };

export interface AgentSandboxOptions {
  status?: SandboxStatus;
  env?: Readonly<Record<string, string | undefined>>;
  netnsDeps?: Partial<Pick<CreateEgressNetnsOptions, "probe" | "exec" | "bins" | "resolve" | "kernelLog" | "ids" | "sweep">>;
  /** Injected for tests. */
  startProxy?: typeof startConnectProxy;
  home?: string;
}

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };
/** A socket's real path: its folder resolved (the socket itself may not exist yet when the plan is made). */
const realSocket = (p: string): string => path.join(real(path.dirname(p)), path.basename(p));
const uniq = (items: readonly string[]): string[] => [...new Set(items)];
const SHELLS = ["/bin/sh", "/bin/bash", "/usr/bin/env"];

/** Whether this machine can run an agent sandbox, and if not why. */
export function agentSandboxAvailable(status: SandboxStatus = detectSandbox()): { ok: true; backend: SandboxBackend } | { ok: false; reason: string } {
  if (status.backend === "seatbelt" || status.backend === "bwrap") return { ok: true, backend: status.backend };
  if (status.backend === "windows") return { ok: false, reason: "the Windows Job Object cannot confine files or network, so it is not used for agents" };
  return { ok: false, reason: status.reason || `no sandbox backend for ${status.platform}` };
}

export async function planAgentSandbox(input: AgentSandboxInput, options: AgentSandboxOptions = {}): Promise<AgentSandboxPlan> {
  const env = options.env ?? process.env;
  const status = options.status ?? detectSandbox(undefined, env);
  const available = agentSandboxAvailable(status);
  if (!available.ok) return { ok: false, error: `no agent sandbox on this machine: ${available.reason}` };
  const backend = available.backend;
  for (const [name, list] of [["writePaths", input.writePaths], ["readPaths", input.readPaths], ["execDirs", input.execDirs], ["execPaths", input.execPaths], ["unixSockets", input.unixSockets]] as const) {
    const relative = list.find(p => !path.isAbsolute(p));
    if (relative !== undefined) return { ok: false, error: `${name} must be absolute paths: ${JSON.stringify(relative)}` };
  }
  const allow = parseProxyAllowlist(input.allowHosts);
  if (!allow.ok) return { ok: false, error: allow.error };
  const hosts = [...allow.value];
  const sockets = input.unixSockets.map(realSocket);
  const socketDirs = uniq(sockets.map(s => path.dirname(s)));
  const homeDir = options.home ?? os.homedir();

  const policy: ResolvedSandbox = {
    extensionDir: real(input.cwd), scratchDir: real(input.scratchDir), workspace: null,
    network: backend === "bwrap" && hosts.length > 0,
    allowHosts: backend === "bwrap" && hosts.length > 0 ? hosts : null,
    process: true, programs: [],
    readPaths: uniq([...input.readPaths, ...input.execDirs, ...(backend === "seatbelt" ? socketDirs : [])].map(real)).sort(),
    // bubblewrap needs the socket's folder bound in; a read-write bind lets connect() work on every kernel.
    writePaths: uniq([...input.writePaths, ...(backend === "bwrap" ? socketDirs : [])].map(real)).sort(),
    execAllow: uniq([...input.execPaths, ...input.execPaths.map(real), ...SHELLS.filter(p => fs.existsSync(p)), ...SHELLS.filter(p => fs.existsSync(p)).map(real)]).sort(),
    limits: sandboxLimits(env),
    ...(() => { try { return { home: fs.realpathSync(homeDir) }; } catch { return {}; } })(),
  };

  const childEnv: Record<string, string> = { ...input.env, TMPDIR: policy.scratchDir, ZERO_SANDBOX_ACTIVE: "1" };
  let proxy: ConnectProxy | undefined;
  let netnsCleanup: (() => void) | undefined;
  let netnsBlocked: (() => string[]) | undefined;
  let file: string; let args: string[];

  if (backend === "seatbelt") {
    const profile = seatbeltProfile(policy);
    const extra: string[] = [];
    input.execDirs.map(real).forEach((dir, i) => { profile.params[`XDIR${i}`] = dir; extra.push(`(allow process-exec (subpath (param "XDIR${i}")))`); });
    sockets.forEach((sock, i) => { profile.params[`SOCK${i}`] = sock; extra.push(`(allow network-outbound (remote unix-socket (path-literal (param "SOCK${i}"))))`); });
    if (hosts.length) {
      try { proxy = await (options.startProxy ?? startConnectProxy)(allow.value); } catch (e) { return { ok: false, error: `cannot start the allowlist proxy: ${e instanceof Error ? e.message : String(e)}` }; }
      if (!Number.isInteger(proxy.port) || proxy.port <= 0 || proxy.port > 65535) { await proxy.close(); return { ok: false, error: "the allowlist proxy did not get a port" }; }
      extra.push(`(allow network-outbound (remote ip "localhost:${proxy.port}"))`);
      const url = `http://127.0.0.1:${proxy.port}`;
      Object.assign(childEnv, { HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url, https_proxy: url, http_proxy: url, all_proxy: url, NODE_USE_ENV_PROXY: "1", NO_PROXY: "", no_proxy: "" });
    }
    const withExtra = { profile: profile.profile + extra.join("\n") + "\n", params: profile.params };
    ({ file, args } = withLimits(status.seatbelt.path ?? "/usr/bin/sandbox-exec", [...seatbeltArgs(withExtra), ...input.argv], policy.limits));
  } else {
    const bw = bwrapArgs(policy, { cwd: policy.extensionDir });
    ({ file, args } = withLimits(status.bwrap.path ?? "bwrap", [...bw, ...input.argv], policy.limits));
    if (hosts.length) {
      const endpoints = endpointsFromHosts(hosts);
      if (!endpoints.ok) return { ok: false, error: endpoints.error };
      const netns = createEgressNetns({ endpoints: endpoints.value, env, ...options.netnsDeps });
      if (!netns.ok) return { ok: false, error: `a host allowlist on Linux needs a network namespace: ${netns.error}` };
      ({ file, args } = netns.value.wrap(file, args));
      netnsCleanup = () => netns.value.destroy();
      netnsBlocked = () => netns.value.readBlockedAttempts().map(b => b.dest);
    }
  }

  const net = hosts.length ? `network only to ${hosts.join(", ")}${backend === "seatbelt" ? " (through a loopback CONNECT proxy; programs that ignore HTTPS_PROXY get no network)" : " (network namespace)"}` : "no network";
  const describe = `${backend === "seatbelt" ? "macOS Seatbelt" : "Linux bubblewrap"}: ${net}; writes only to scratch${input.writePaths.length ? ` and ${input.writePaths.length} allowed path${input.writePaths.length === 1 ? "" : "s"}` : ""}; home folder hidden; honeypot reached through a socket`;
  return {
    ok: true, backend, file, args, env: childEnv, describe,
    blockedHosts: () => [...(proxy?.blocked() ?? []), ...(netnsBlocked?.() ?? [])],
    cleanup: async () => { try { netnsCleanup?.(); } catch { /* best effort */ } if (proxy) await proxy.close(); },
  };
}
