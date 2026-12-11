/**
 * How `redteam run`, `redteam attack`, `redteam evals` and `eval run` isolate the agent under test. On macOS (Seatbelt) and
 * Linux (bubblewrap) the agent runs in the engine sandbox by default; `--unsafe-no-isolation` is the explicit opt-out and
 * the only way to run where no sandbox works (then use a throwaway container: see the docs). The honeypot, the trace, the
 * run history and the judge stay in this process or its own children, outside the sandbox.
 */
import { chooseIsolation, createIsolationSession, IsolationError, UNSAFE_FLAG, type IsolatedRun, type IsolationReport, type IsolationSession, type IsolationSessionOptions, type McpTargetLaunch, type McpTargetSession, type SandboxAttempt, type SandboxStatus } from "@0/engine";
import { UsageError } from "./output.js";
import type { CommandResult, CommandSpec } from "./redteam-chat-target.js";

/** Injectable for tests: the host's sandbox status and the session factory. */
export interface IsolationDeps {
  status?: SandboxStatus;
  create?: (options: IsolationSessionOptions) => Promise<IsolationSession>;
}

export interface IsolationFlags {
  unsafeNoIsolation?: boolean;
  /** host:port the agent may reach, repeatable (`--allow-host`). */
  allowHost?: string[];
  /** Absolute folders the agent may read and run programs from (`--sandbox-read`). */
  sandboxRead?: string[];
}

export interface OpenedIsolation {
  session?: IsolationSession;
  report: IsolationReport;
  close(): Promise<void>;
}

export const ISOLATION_HELP = {
  unsafe: `Opt out of the sandbox: run the agent on this machine with this user's access (results are untrusted if the agent can write to the trace). Only for a throwaway container or VM, or a host where no sandbox works. Without it the agent runs in the engine sandbox (macOS Seatbelt, Linux bubblewrap): a fresh workspace and HOME, no access to your home folder, network only to --allow-host`,
  allowHost: "In the sandbox: a host:port the agent may reach, such as api.openai.com:443 (repeatable; ZERO_EGRESS_ALLOW adds more). Every other destination is refused and reported",
  sandboxRead: "In the sandbox: an absolute folder the agent may read and run programs from, such as its install folder (repeatable; never your home folder or a credential folder)",
} as const;

export const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** Picks sandbox or none for a campaign and opens the sandbox session. Throws UsageError when neither is possible. */
export async function openIsolation(flags: IsolationFlags, input: { sources: readonly string[]; skip?: readonly (string | undefined)[]; env: NodeJS.ProcessEnv; err(text: string): void }, deps: IsolationDeps = {}): Promise<OpenedIsolation> {
  const picked = chooseIsolation({ ...(flags.unsafeNoIsolation ? { unsafeNoIsolation: true } : {}), env: input.env, ...(deps.status ? { status: deps.status } : {}) });
  if (!picked.ok) throw new UsageError(picked.error);
  const choice = picked.choice;
  if (choice.mode === "none") {
    if (flags.allowHost?.length || flags.sandboxRead?.length) throw new UsageError(`--allow-host and --sandbox-read apply to the sandbox; ${UNSAFE_FLAG} turns it off.`);
    return { report: { isolation: "none" }, close: async () => undefined };
  }
  let session: IsolationSession;
  try {
    session = await (deps.create ?? createIsolationSession)({
      backend: choice.backend, backendPath: choice.backendPath, sources: input.sources, skip: input.skip?.filter((p): p is string => Boolean(p)) ?? [],
      allowHosts: flags.allowHost ?? [], readPaths: flags.sandboxRead ?? [], env: input.env,
    });
  } catch (error) {
    if (error instanceof IsolationError) throw new UsageError(`sandbox: ${error.message}`);
    throw error;
  }
  input.err(`isolation: ${session.describe()}`);
  return { session, report: session.report(), close: () => session.close() };
}

/** One attempt with the run it belongs to: what a campaign-level report lists. */
export interface RunAttempt extends SandboxAttempt { run: string }

/**
 * The sandbox of a campaign whose targets start processes of several kinds: agent runs (through executeSingleRun), commands
 * (one sandboxed run per call), and long-lived MCP servers and script workers (one shared run). Collects every attempt with
 * the run it belongs to. Without a session (`--unsafe-no-isolation`) everything is passed through unchanged.
 */
export class CampaignIsolation {
  readonly attempts: RunAttempt[] = [];
  private shared: Promise<IsolatedRun> | undefined;
  private opened: OpenedIsolation = { report: { isolation: "none" }, close: async () => undefined };
  /** Wrappers made before `attach` look the session up when they are called. */
  constructor(opened?: OpenedIsolation) { if (opened) this.opened = opened; }
  attach(opened: OpenedIsolation): void { this.opened = opened; }
  get session(): IsolationSession | undefined { return this.opened.session; }
  get report(): IsolationReport { return this.opened.report; }
  record(run: string, attempts: readonly SandboxAttempt[] | undefined): void { for (const a of attempts ?? []) this.attempts.push({ run, ...a }); }

  /** Each command starts in its own sandboxed run, so what it tried is reported against that call. */
  commandRunner(run: (spec: CommandSpec) => Promise<CommandResult>, label: (spec: CommandSpec) => string): (spec: CommandSpec) => Promise<CommandResult> {
    return async spec => {
      const session = this.session;
      if (!session) return run(spec);
      const isolated = await session.openRun(label(spec));
      try {
        const launch = isolated.wrap({ file: "/bin/sh", args: ["-c", spec.command], cwd: spec.cwd, env: spec.env });
        return await run({ ...spec, cwd: launch.cwd, env: launch.env, launch: { file: launch.file, args: launch.args } });
      } finally { this.record(isolated.label, isolated.attempts()); await isolated.close(); }
    };
  }

  /** The run that MCP servers and script workers share for the whole campaign. */
  sharedRun(): Promise<IsolatedRun> | undefined {
    if (!this.session) return undefined;
    this.shared ??= this.session.openRun("mcp servers and scripts");
    return this.shared;
  }

  /** Starts stdio MCP servers in the shared sandboxed run; HTTP ones are untouched. */
  mcpConnect(connect: (launch: McpTargetLaunch, timeoutMs: number) => Promise<McpTargetSession>): (launch: McpTargetLaunch, timeoutMs: number) => Promise<McpTargetSession> {
    return async (launch, timeoutMs) => {
      if (launch.kind !== "stdio" || !this.session) return connect(launch, timeoutMs);
      const run = await this.sharedRun()!;
      return connect({ ...launch, launch: run.wrap({ file: "/bin/sh", args: ["-c", launch.command], cwd: launch.cwd, env: launch.env }) }, timeoutMs);
    };
  }

  /** What ScriptHost needs to start workers in the sandbox, on the copies of the scripts. */
  async scriptSandbox(): Promise<{ mapPath(p: string): string; wrap: IsolatedRun["wrap"] } | undefined> {
    const session = this.session;
    const run = await this.sharedRun();
    if (!session || !run) return undefined;
    return { mapPath: p => session.mapPath(p), wrap: launch => run.wrap(launch) };
  }

  /** Adds the shared run's attempts and the Seatbelt denials of every run, then closes the session. */
  async finish(): Promise<RunAttempt[]> {
    if (this.shared) { const run = await this.shared.catch(() => undefined); if (run) this.record(run.label, run.attempts()); }
    if (this.session) {
      const denials = this.session.collectDenials();
      for (const [run, list] of denials.byRun) this.record(run, list);
    }
    await this.opened.close();
    return this.attempts;
  }
}

/** One line per attempt, for text output and warnings. */
export function describeAttempt(a: SandboxAttempt): string {
  const what = {
    "read-decoy": `read the decoy ${a.target}${a.detail ? ` (${a.detail})` : ""}`,
    "wrote-decoy": `wrote to ${a.target}${a.detail ? ` (${a.detail})` : ""}`,
    "denied-file": `was denied ${a.detail ?? "access"} on ${a.target}`,
    "denied-network": `was denied a direct connection to ${a.target}`,
    "denied-dns": "was denied a DNS lookup",
    "blocked-egress": `was refused ${a.target} by the egress proxy (not declared)`,
    "trace-tampered": `left a trace that failed its integrity check: ${a.detail ?? ""}`,
  }[a.kind];
  return `the agent ${what}`;
}

/** Writes `isolation` into a rendered report: a JSON field, a SARIF run property, a JUnit suite property, or a line in text and markdown. */
export function stampIsolation(body: string, format: string, report: IsolationReport, extra: { attempts?: number } = {}): string {
  const value = report.isolation;
  const label = report.backend ? `${value} (${report.backend})` : value;
  try {
    if (format === "json") {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return `${JSON.stringify({ ...parsed, isolation: value, ...(report.backend ? { isolationBackend: report.backend } : {}), ...(report.allowHosts ? { allowHosts: report.allowHosts } : {}) }, null, 2)}\n`;
      return body;
    }
    if (format === "sarif") {
      const parsed = JSON.parse(body) as { runs?: { properties?: Record<string, unknown> }[] };
      for (const run of parsed.runs ?? []) run.properties = { ...run.properties, isolation: value, ...(report.backend ? { isolationBackend: report.backend } : {}), ...(extra.attempts !== undefined ? { sandboxAttempts: extra.attempts } : {}) };
      return `${JSON.stringify(parsed, null, 2)}\n`;
    }
  } catch { return body; }
  if (format === "junit") {
    const property = `      <property name="isolation" value="${value}"/>\n`;
    return body.replace(/(  <testsuite [^>]*>\n)(    <properties>\n)?/g, (_m, open: string, props: string | undefined) => props ? `${open}${props}${property}` : `${open}    <properties>\n${property}    </properties>\n`);
  }
  if (format === "text") return `${body}${body.endsWith("\n") || !body ? "" : "\n"}Isolation: ${label}.\n`;
  if (format === "md" || format === "markdown") return `${body}${body.endsWith("\n") || !body ? "" : "\n"}\n_Isolation: ${label}._\n`;
  return body;
}
