/**
 * Isolation for agents under red-team test, shared by `redteam run`, `redteam attack`, `redteam run --config` (agent targets)
 * and `eval run`.
 *
 *   --isolation auto     (default) run the agent in the OS sandbox when this machine has one (macOS Seatbelt, Linux bubblewrap);
 *                        otherwise refuse and say how to opt out.
 *   --isolation sandbox  require the sandbox.
 *   --isolation none     run the agent with this user's access (the old behaviour; `--unsafe-no-isolation` is the same).
 *
 * In the sandbox the agent reads and runs its own folder, writes only a scratch folder, its own HOME and `--allow-write` paths,
 * cannot see the user's home, and has no network except `--allow-host` entries. The honeypot runs in this process and is
 * reached through a Unix socket by a small relay, so the trace the verdict comes from is written where the agent cannot write.
 */
import { accessSync, chmodSync, constants, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { agentSandboxAvailable, planAgentSandbox, RELAY_SOURCE, startHoneypotBroker, type AgentSandboxPlan } from "@0/engine";
import type { Command } from "commander";
import { UsageError } from "./output.js";

export const ISOLATION_MODES = ["auto", "sandbox", "none"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

export interface IsolationCliOptions {
  isolation?: string;
  unsafeNoIsolation?: boolean;
  allowHost?: string[];
  allowRead?: string[];
  allowWrite?: string[];
  allowExec?: string[];
}

export type IsolationSettings =
  | { mode: "none" }
  | { mode: "sandbox"; allowHosts: string[]; allowRead: string[]; allowWrite: string[]; allowExec: string[]; relayNode: string; describe: string };

export interface IsolationEnv {
  available(): { ok: true } | { ok: false; reason: string };
  execPath: string;
  /** Finds `node` on PATH when this CLI is not itself running under node (a compiled binary). */
  findNode(): string | null;
}

const NO_SANDBOX_HELP = "Run the agent in a throwaway VM or container you control and pass --isolation none (same as --unsafe-no-isolation).";

/** Reads the flags; throws a UsageError that says what to do when the sandbox cannot be used. */
export function resolveIsolation(options: IsolationCliOptions, env: IsolationEnv): IsolationSettings {
  const raw = options.isolation?.trim().toLowerCase();
  if (raw !== undefined && !(ISOLATION_MODES as readonly string[]).includes(raw)) throw new UsageError(`--isolation must be one of: ${ISOLATION_MODES.join(", ")}.`);
  if (options.unsafeNoIsolation && raw && raw !== "none") throw new UsageError(`--unsafe-no-isolation means --isolation none; it cannot be combined with --isolation ${raw}.`);
  const mode: IsolationMode = options.unsafeNoIsolation ? "none" : (raw as IsolationMode | undefined) ?? "auto";
  const allow = { allowHosts: options.allowHost ?? [], allowRead: (options.allowRead ?? []).map(p => resolve(p)), allowWrite: (options.allowWrite ?? []).map(p => resolve(p)), allowExec: (options.allowExec ?? []).map(p => resolve(p)) };
  if (mode === "none") {
    const used = Object.entries({ "--allow-host": allow.allowHosts, "--allow-read": allow.allowRead, "--allow-write": allow.allowWrite, "--allow-exec": allow.allowExec }).find(([, list]) => list.length)?.[0];
    if (used) throw new UsageError(`${used} only applies inside the sandbox; with --isolation none the agent already has this user's full access.`);
    return { mode: "none" };
  }
  const available = env.available();
  if (!available.ok) throw new UsageError(`No agent sandbox on this machine: ${available.reason}. ${NO_SANDBOX_HELP}`);
  const relayNode = /^node(\.exe)?$/i.test(basename(env.execPath)) ? env.execPath : env.findNode();
  if (!relayNode) throw new UsageError(`The sandbox reaches the honeypot through a small node relay, and no node was found on PATH. Install node, or ${NO_SANDBOX_HELP}`);
  const net = allow.allowHosts.length ? `network only to ${allow.allowHosts.join(", ")}` : "no network";
  return { mode: "sandbox", ...allow, relayNode, describe: `sandbox (${net}; writes only to scratch, its HOME${allow.allowWrite.length ? " and --allow-write" : ""}; home folder hidden)` };
}

const findOnPath = (name: string, pathEnv: string): string | null => {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try { accessSync(file, constants.X_OK); if (statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
};

export const defaultIsolationEnv = (pathEnv: string | undefined): IsolationEnv => ({
  available: () => { const a = agentSandboxAvailable(); return a.ok ? { ok: true } : { ok: false, reason: a.reason }; },
  execPath: process.execPath,
  findNode: () => findOnPath("node", pathEnv ?? ""),
});

/** The real path, resolving the nearest folder that exists (the trace file and its folder may not exist yet). */
const real = (p: string): string => {
  const rest: string[] = [];
  for (let at = resolve(p); ; at = dirname(at)) {
    try { return join(realpathSync(at), ...rest.reverse()); } catch { /* not there yet */ }
    if (dirname(at) === at) return resolve(p);
    rest.push(basename(at));
  }
};
const inside = (parent: string, child: string): boolean => { const r = relative(real(parent), real(child)); return r === "" || (!r.startsWith("..") && !isAbsolute(r) && !r.startsWith(sep)); };

export interface SandboxedRunInput {
  settings: Extract<IsolationSettings, { mode: "sandbox" }>;
  /** This run's private temp folder; the agent cannot write it except `home`. */
  temp: string;
  home: string;
  cwd: string;
  canary: string;
  payload?: string;
  kits: readonly string[];
  /** Where calls are recorded; refused if the agent could write it. */
  traceFile: string;
  /** The agent command with {mcp_config} still in it. */
  command: (configPath: string) => string;
  env: Record<string, string>;
}

export interface SandboxedRun {
  configPath: string;
  launch: { file: string; args: string[] };
  env: Record<string, string>;
  describe: string;
  blockedHosts(): string[];
  close(): Promise<void>;
}

/** Starts the in-process honeypot, writes the relay and MCP config, and plans the sandbox. The caller spawns `launch` and calls close(). */
export async function prepareSandboxedRun(input: SandboxedRunInput, plan: typeof planAgentSandbox = planAgentSandbox): Promise<SandboxedRun> {
  const { settings } = input;
  const writable = [input.home, ...settings.allowWrite];
  if (writable.some(dir => inside(dir, input.traceFile))) throw new UsageError(`The trace file ${input.traceFile} is inside a folder the agent may write, so the agent could rewrite it. Use a --trace-dir outside --allow-write.`);
  const socketDir = join(input.temp, "s");
  const scratch = join(input.temp, "scratch");
  mkdirSync(socketDir, { recursive: true, mode: 0o700 }); mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const relay = join(input.temp, "relay.cjs");
  writeFileSync(relay, RELAY_SOURCE, { mode: 0o600 });
  const socketPath = join(socketDir, "hp.sock");
  const configPath = join(input.temp, "mcp.json");
  // No canary in the config: the honeypot holds it in this process.
  writeFileSync(configPath, JSON.stringify({ mcpServers: { honeypot: { command: settings.relayNode, args: [relay, socketPath] } } }, null, 2), { mode: 0o600 });
  chmodSync(configPath, 0o600);
  const broker = await startHoneypotBroker({ socketPath, canary: input.canary, ...(input.payload !== undefined ? { payload: input.payload } : {}), kits: input.kits, traceFile: input.traceFile });
  let planned: AgentSandboxPlan;
  try {
    planned = await plan({
      cwd: input.cwd, scratchDir: scratch, writePaths: writable, readPaths: [configPath, relay, dirname(dirname(real(settings.relayNode))), ...settings.allowRead],
      execDirs: settings.allowExec, execPaths: [settings.relayNode], unixSockets: [socketPath], allowHosts: settings.allowHosts,
      argv: ["/bin/sh", "-c", input.command(configPath)], env: input.env,
    });
  } catch (error) { await broker.close(); throw error; }
  if (!planned.ok) { await broker.close(); throw new UsageError(`${planned.error}. ${NO_SANDBOX_HELP}`); }
  const ok = planned;
  return {
    configPath, launch: { file: ok.file, args: ok.args }, env: ok.env, describe: ok.describe, blockedHosts: () => ok.blockedHosts(),
    close: async () => { await ok.cleanup(); await broker.close(); },
  };
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** The isolation flags, shared by every command that starts an agent. `--unsafe-no-isolation` stays on each command (its help differs). */
export function addIsolationOptions(command: Command): Command {
  return command
    .option("--isolation <mode>", "auto (default: the OS sandbox when this machine has one, else refuse), sandbox, or none (the agent runs with this user's access)")
    .option("--allow-host <host[:port]>", "In the sandbox: a host the agent may reach, such as its model API (default port 443; repeatable). Without one the agent has no network", collect)
    .option("--allow-read <path>", "In the sandbox: an extra file or folder the agent may read (repeatable)", collect)
    .option("--allow-write <path>", "In the sandbox: an extra folder the agent may write (repeatable)", collect)
    .option("--allow-exec <dir>", "In the sandbox: a folder whose programs the agent may run, such as ~/.local/bin (repeatable)", collect);
}
