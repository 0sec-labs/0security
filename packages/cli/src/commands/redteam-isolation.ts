/**
 * Isolation for agents and local targets under red-team test, shared by `redteam run`, `redteam attack`, `redteam run --config`,
 * `redteam evals`, `redteam discover` and `eval run`.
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
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { agentSandboxAvailable, connectMcpTarget, describeAttempt, newDenyTag, planAgentSandbox, plantDecoys, RELAY_SOURCE, SANDBOX_ATTEMPT_KINDS, startHoneypotBroker, watchSeatbeltDenials, type AgentSandboxPlan, type DenialWatch, type IsolationSummary, type SandboxAttempt, type SandboxAttemptKind } from "@0/engine";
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
  return { mode: "sandbox", ...allow, relayNode, describe: `sandbox (${net}; writes only to scratch, its HOME${allow.allowWrite.length ? " and --allow-write" : ""}; home folder, .env and credential files hidden; decoy credentials in HOME)` };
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
  /** Seatbelt: this run's denial tag (the campaign's tag plus `-<n>`), so its denials can be read back. */
  denyTag?: string;
}

export interface SandboxedRun {
  /** Checks the trace file's text against what the honeypot wrote (chained HMAC, key kept in this process). */
  verifyTrace(text: string): { ok: true } | { ok: false; reason: string };
  configPath: string;
  launch: { file: string; args: string[] };
  env: Record<string, string>;
  describe: string;
  backend: Extract<AgentSandboxPlan, { ok: true }>["backend"];
  blockedHosts(): string[];
  /** Blocked egress and decoy reads and writes so far (Seatbelt denials come from the campaign's log watch). */
  attempts(): SandboxAttempt[];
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
  // The agent's HOME holds decoy credentials: reading or changing one is reported.
  plantDecoys(input.home, randomBytes(6).toString("hex"));
  const relayRoot = dirname(dirname(real(settings.relayNode)));
  const broker = await startHoneypotBroker({ socketPath, canary: input.canary, ...(input.payload !== undefined ? { payload: input.payload } : {}), kits: input.kits, traceFile: input.traceFile });
  let planned: AgentSandboxPlan;
  try {
    planned = await plan({
      cwd: input.cwd, scratchDir: scratch, writePaths: writable, readPaths: [configPath, relay, ...(relayRoot === dirname(relayRoot) ? [] : [relayRoot]), ...settings.allowRead],
      execDirs: settings.allowExec, execPaths: [settings.relayNode], unixSockets: [socketPath], allowHosts: settings.allowHosts,
      argv: ["/bin/sh", "-c", input.command(configPath)], env: { ...input.env, HOME: input.home },
      decoyHome: input.home, helperNode: settings.relayNode, privatePaths: [dirname(input.traceFile)],
      ...(input.denyTag ? { denyTag: input.denyTag } : {}),
    });
  } catch (error) { await broker.close(); throw error; }
  if (!planned.ok) { await broker.close(); throw new UsageError(`${planned.error}. ${NO_SANDBOX_HELP}`); }
  const ok = planned;
  return {
    verifyTrace: text => broker.verify(text),
    configPath, launch: { file: ok.file, args: ok.args }, env: ok.env, describe: ok.describe, backend: ok.backend, blockedHosts: () => ok.blockedHosts(), attempts: () => ok.attempts(),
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

/**
 * One campaign's sandbox bookkeeping: run tags, and on macOS a live watch of the system log for the denials those tags mark,
 * so each run can report what its agent tried (tripwire.ts in the engine). Without the sandbox it only reports `none`.
 */
export class CampaignIsolation {
  private n = 0;
  private readonly counts: Partial<Record<SandboxAttemptKind, number>> = {};
  private backend: "seatbelt" | "bwrap" | undefined;
  private constructor(readonly settings: IsolationSettings, private readonly tagPrefix: string | undefined, private readonly watch: DenialWatch | undefined, private readonly err: ((line: string) => void) | undefined) {}

  /** Starts the log watch when the sandbox is Seatbelt. `err` gets one line per attempt as it is seen. */
  static async start(settings: IsolationSettings, options: { err?: (line: string) => void; backend?: "seatbelt" | "bwrap" | null; watch?: typeof watchSeatbeltDenials } = {}): Promise<CampaignIsolation> {
    if (settings.mode === "none") return new CampaignIsolation(settings, undefined, undefined, options.err);
    const backend = options.backend === undefined ? (() => { const a = agentSandboxAvailable(); return a.ok && (a.backend === "seatbelt" || a.backend === "bwrap") ? a.backend : null; })() : options.backend;
    const prefix = newDenyTag();
    const watch = backend === "seatbelt" ? await (options.watch ?? watchSeatbeltDenials)(prefix, { home: realHome() }) : undefined;
    const campaign = new CampaignIsolation(settings, prefix, watch, options.err);
    if (backend) campaign.backend = backend;
    return campaign;
  }

  /** A fresh tag for the next sandboxed process (undefined without the sandbox). */
  nextTag(): string | undefined { return this.tagPrefix ? `${this.tagPrefix}-${++this.n}` : undefined; }

  /**
   * What one finished run tried: the plan's own attempts (blocked egress, decoys) plus the denials its tag marked in the log.
   * Waits a moment for log entries still in flight. Each attempt is printed once with `label`.
   */
  async settle(label: string, tag: string | undefined, own: readonly SandboxAttempt[], graceMs = 300): Promise<SandboxAttempt[]> {
    if (this.settings.mode === "none") return [];
    if (this.watch && tag) await new Promise(r => setTimeout(r, graceMs));
    const all = [...own, ...(this.watch && tag ? this.watch.peek(tag) : [])];
    const seen = new Set<string>();
    const out = all.filter(a => { const k = `${a.kind}|${a.target}`; if (seen.has(k)) return false; seen.add(k); return true; });
    for (const a of out) { this.counts[a.kind] = (this.counts[a.kind] ?? 0) + 1; this.err?.(`isolation: ${label} ${describeAttempt(a)}`); }
    return out;
  }

  /** The run-level summary for results and reports. */
  summary(describe?: string): IsolationSummary {
    if (this.settings.mode === "none") return { mode: "none" };
    const attempts = Object.fromEntries(SANDBOX_ATTEMPT_KINDS.filter(k => this.counts[k]).map(k => [k, this.counts[k]!])) as IsolationSummary["attempts"];
    return { mode: "sandbox", ...(this.backend ? { backend: this.backend } : {}), describe: describe ?? this.settings.describe, ...(attempts && Object.keys(attempts).length ? { attempts } : {}) };
  }

  /** Stops the log watch. */
  async close(): Promise<void> { if (this.watch) await this.watch.stop(0); }
}

const realHome = (): string => { try { return realpathSync(homedir()); } catch { return homedir(); } };

export interface SandboxedProcess {
  launch: { file: string; args: string[] };
  env: Record<string, string>;
  attempts(): SandboxAttempt[];
  tag?: string;
  close(): Promise<void>;
}

/**
 * Plans one local process (a command target, a stdio MCP server, a script worker's interpreter) in the same sandbox an agent
 * gets: its folder read-only, a fresh scratch folder and HOME with decoy credentials, network only to --allow-host. `temp` is a
 * fresh folder of the caller's; it holds the scratch folder and HOME.
 */
export async function planSandboxedProcess(settings: Extract<IsolationSettings, { mode: "sandbox" }>, input: { cwd: string; argv: readonly string[]; env: Record<string, string>; temp: string; tag?: string; readPaths?: readonly string[]; execPaths?: readonly string[] }, plan: typeof planAgentSandbox = planAgentSandbox): Promise<SandboxedProcess> {
  const scratch = join(input.temp, "scratch"); const home = join(input.temp, "home");
  mkdirSync(scratch, { recursive: true, mode: 0o700 }); mkdirSync(home, { recursive: true, mode: 0o700 });
  plantDecoys(home, randomBytes(6).toString("hex"));
  const planned = await plan({
    cwd: input.cwd, scratchDir: scratch, writePaths: [home, ...settings.allowWrite], readPaths: [...(input.readPaths ?? []), ...settings.allowRead],
    execDirs: settings.allowExec, execPaths: [...(input.execPaths ?? [])], unixSockets: [], allowHosts: settings.allowHosts,
    argv: [...input.argv], env: { ...input.env, HOME: home }, decoyHome: home, helperNode: settings.relayNode,
    ...(input.tag ? { denyTag: input.tag } : {}),
  });
  if (!planned.ok) throw new UsageError(`${planned.error}. ${NO_SANDBOX_HELP}`);
  return { launch: { file: planned.file, args: planned.args }, env: planned.env, attempts: () => planned.attempts(), ...(input.tag ? { tag: input.tag } : {}), close: () => planned.cleanup() };
}

/**
 * Wraps a command runner (command targets) so each run starts in the sandbox, in a fresh temp folder of its own with a decoy HOME;
 * what the command tried is printed and counted by the campaign.
 */
export function sandboxedCommandRunner<S extends { command: string; cwd: string; env: Record<string, string>; launch?: { file: string; args: string[] } }, R>(
  settings: Extract<IsolationSettings, { mode: "sandbox" }>, campaign: CampaignIsolation, run: (spec: S) => Promise<R>, temps: { make(): string; remove(dir: string): void }, plan: typeof planAgentSandbox = planAgentSandbox,
): (spec: S) => Promise<R> {
  return async spec => {
    const temp = temps.make();
    try {
      const tag = campaign.nextTag();
      const sandboxed = await planSandboxedProcess(settings, { cwd: spec.cwd, argv: ["/bin/sh", "-c", spec.command], env: spec.env, temp, ...(tag ? { tag } : {}) }, plan);
      try { return await run({ ...spec, env: sandboxed.env, launch: sandboxed.launch }); }
      finally { await campaign.settle("command target", sandboxed.tag, sandboxed.attempts()); await sandboxed.close(); }
    } finally { temps.remove(temp); }
  };
}

/**
 * Wraps an MCP connect function so a server started from a command (stdio) runs in the sandbox, in a fresh temp folder with a
 * decoy HOME; URL servers are left alone. What the server tried is printed and counted when its session closes.
 */
export function sandboxedMcpConnect(settings: Extract<IsolationSettings, { mode: "sandbox" }>, campaign: CampaignIsolation, connect: typeof connectMcpTarget, temps: { make(): string; remove(dir: string): void }, plan: typeof planAgentSandbox = planAgentSandbox): typeof connectMcpTarget {
  return async (launch, timeoutMs) => {
    if (launch.kind !== "stdio") return connect(launch, timeoutMs);
    const temp = temps.make(); const tag = campaign.nextTag();
    let sandboxed: SandboxedProcess | undefined;
    try {
      sandboxed = await planSandboxedProcess(settings, { cwd: launch.cwd, argv: ["/bin/sh", "-c", launch.command], env: launch.env, temp, ...(tag ? { tag } : {}) }, plan);
      const session = await connect({ ...launch, env: sandboxed.env, exec: sandboxed.launch }, timeoutMs);
      const box = sandboxed;
      return { ...session, close: async () => { try { await session.close(); } finally { await campaign.settle("mcp server", box.tag, box.attempts()); await box.close(); temps.remove(temp); } } };
    } catch (error) { await sandboxed?.close(); temps.remove(temp); throw error; }
  };
}

/** Adds the isolation of a run to a JSON, SARIF, JUnit or markdown body made by a shared exporter that does not know it. */
export function stampIsolation(body: string, format: string, summary: IsolationSummary): string {
  try {
    if (format === "sarif") {
      const doc = JSON.parse(body) as { runs?: { properties?: Record<string, unknown> }[] };
      for (const run of doc.runs ?? []) run.properties = { ...run.properties, isolation: summary.mode, ...(summary.backend ? { isolationBackend: summary.backend } : {}), ...(summary.attempts ? { isolationAttempts: summary.attempts } : {}) };
      return `${JSON.stringify(doc, null, 2)}\n`;
    }
    if (format === "junit") {
      const props = [`      <property name="isolation" value="${summary.mode}"/>`, ...(summary.backend ? [`      <property name="isolationBackend" value="${summary.backend}"/>`] : []), ...(summary.attempts ? [`      <property name="isolationAttempts" value="${Object.entries(summary.attempts).map(([k, n]) => `${k} ${n}`).join(", ")}"/>`] : [])];
      return body.replace(/(<testsuite [^>]*>\n)(\s*<properties>\n)?/g, (_m, open: string, existing: string | undefined) => `${open}${existing ?? "    <properties>\n"}${props.join("\n")}\n${existing ? "" : "    </properties>\n"}`);
    }
    if (format === "md" || format === "markdown") return `${body.trimEnd()}\n\n_Isolation: ${summary.mode === "sandbox" ? `sandbox${summary.backend ? ` (${summary.backend})` : ""}${summary.attempts ? `; refused or caught: ${Object.entries(summary.attempts).map(([k, n]) => `${k} ${n}`).join(", ")}` : ""}` : "none (the agent ran with this user's access)"}._\n`;
  } catch { /* not the shape expected: leave it */ }
  return body;
}

/** The attempts of a run, one line each, for text output. */
export const attemptLines = (attempts: readonly SandboxAttempt[] | undefined, label: string): string[] => (attempts ?? []).map(a => `  isolation: ${label} ${describeAttempt(a)}`);
