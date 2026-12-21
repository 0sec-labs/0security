import "./apply-env-aliases.js";
// Last-resort crash capture (consent-gated; see crash-capture.ts). Must stay right after env aliases.
import "./crash-capture-install.js";
import { Command } from "commander";
import { pathToFileURL } from "node:url";
import chalk from "chalk";
import { exitWhenOrphaned, installConsoleShutdown } from "./child-lifecycle.js";
import { VERSION } from "@0/engine/shared";
import {
  analyticsPipeline,
  analyticsOptedOut,
  TOOL_DEFINITIONS,
  createHerdrEventSink,
  eventBus,
  maybeSubscribeOperationalEventSink,
  presentationEventSink,
} from "@0/engine";
import { getSettings, getSettingSources } from "./state/settings-store.js";
import { lifecycleSuppressed } from "./lifecycle-gate.js";
import { isAgentChildProcess } from "@0/engine/storage";
import { maybeLoadCodexAuth } from "./codex-auth.js";
import { presentationEventBus } from "./presentation/event-bus.js";
import {
  installConsolePresentationBridge,
  installProcessPresentationStreamBridge,
} from "./presentation/process-output.js";
import { launchConfiguredWorkbench } from "./workbench.js";
import { remoteBackendClientId } from "./backend-client-mode.js";
import { savedConnectionEnvPatch } from "./connection-env.js";
import { commandPathsOf, crashCommandFromArgv, setCrashCommandPaths } from "./crash-capture.js";
import { surfaceFromArgv } from "./surface.js";
import { detectInstallKind } from "./utils/install-origin.js";
import { createRootProgram } from "./program.js";
import { invokedProgramName } from "./program-name.js";
import { registerLazyCommandTree, targetTopLevel } from "./commands/lazy-tree.js";
import { UsageError, errorLine, wantsJsonOutput } from "./commands/output.js";
import { applyErrorPolicy } from "./commands/layout.js";
import { getReleaseChannel } from "./state/runtime.js";
import { maybePrintTelemetryNotice } from "./telemetry-notice.js";

// Private session workers must not rediscover host accounts or execution profiles.
if (process.argv.includes("--host-console-worker")) {
  await (await import("./host-console-worker.js")).runHostConsoleWorker();
  process.exit(0);
}

// Cross the execution boundary before reading host login state, applying updates
// or starting the console. The guest receives the original argv and terminal.
try {
  const workbenchInner = process.argv[2] === "--workbench-inner";
  const workbenchExitCode = await launchConfiguredWorkbench(process.argv.slice(2));
  if (workbenchExitCode !== undefined) process.exit(workbenchExitCode);
  // The controller protocol starts only after launchConfiguredWorkbench validates guest admission.
  const entry = process.argv[3];
  if (workbenchInner && process.argv[2] === "workbench" && process.argv.length === 4
      && (entry === "run-agent" || entry === "console-agent")) {
    const guest = await import("./workbench-console-guest.js");
    process.exit(await (entry === "run-agent" ? guest.runWorkbenchCliGuest() : guest.runWorkbenchConsoleGuest()));
  }
} catch (error) {
  process.stderr.write(`[0] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(125);
}
const isRemoteBackendClient = process.argv[2] === "api" || Boolean(remoteBackendClientId(process.argv.slice(2)));
const isWorkbenchManagement = ["workbench", "config", "reports", "connections", "models", "github", "usage", "audit-log"].includes(process.argv[2] ?? "")
  || (process.argv[2] === "findings" && process.argv[3] === "reports") || (process.argv[2] === "doctor" && process.argv[3] === "workbench");


// Legacy command modules still use console methods. Bridge those bytes into
// the canonical stream at the process boundary without changing their output.
installConsolePresentationBridge();
installProcessPresentationStreamBridge();
// Local-dev convenience: if `codex login` has run (~/.codex/auth.json) and no
// ZERO_CHATGPT_* token is in the env, plumb the codex tokens in so the engine
// resolves to the chatgpt-codex provider (highest priority) instead of falling
// through to stale AZURE_OPENAI_API_KEY / OPENAI_API_KEY. No-op in the cloud
// worker (it sets the tokens itself) and when a token is already present.
if (!isWorkbenchManagement && !isRemoteBackendClient) maybeLoadCodexAuth();


/** The fixed install-method label for telemetry, from the same detection the updater uses. */
function installMethodLabel(): string {
  try {
    const kind = detectInstallKind().kind;
    return kind === "binary" ? "script" : kind;
  } catch {
    return "other";
  }
}

// The settings store initializes the pipeline and preserves explicit environment
// restrictions. Do not overwrite the tier env or reinitialize from env alone.
try {
  // Usage events carry the same surface label as crash reports (one shared function).
  analyticsPipeline.configure({
    surface: surfaceFromArgv(process.argv),
    releaseChannel: getReleaseChannel(),
    installMethod: installMethodLabel(),
    knownToolNames: Object.values(TOOL_DEFINITIONS).map((tool) => tool.name),
  });
  const settings = getSettings();
  // Lifecycle events follow the notice: none for help, version, completion, CI or machine output
  // unless `analyticsLevel usage` was set in a settings file.
  analyticsPipeline.setLifecycleSuppressed(lifecycleSuppressed({
    args: process.argv.slice(2),
    explicitOptIn: settings.analyticsLevel === "usage" && getSettingSources().analyticsLevel !== "default",
  }));
  // Telemetry is automatic by default: say so once, on stderr, for interactive runs only.
  maybePrintTelemetryNotice({
    args: process.argv.slice(2),
    telemetryActive: !isAgentChildProcess() && !analyticsOptedOut() && (settings.analyticsLevel !== "off" || settings.diagnosticReporting === "automatic"),
  });
} catch {
  analyticsPipeline.setLevel("off");
}

// Operational NDJSON stderr sink (ZERO_LOG_FORMAT=json). Opt-in metadata-
// only logging — writes one NDJSON line per allowlisted lifecycle / cost
// event to stderr. Strips all sensitive fields (prompts, responses,
// reasoning, tool args, finding evidence, token deltas, auth material,
// raw error text). No effect unless the env var is set.
maybeSubscribeOperationalEventSink();

// Every core event also enters the process-local canonical presentation stream.
// Legacy cloud/stdout and Herdr projections remain independent adapters.
eventBus.subscribe(presentationEventSink(presentationEventBus));

// Report coarse agent state to herdr when 0 is running inside one of its
// panes, so the pane shows working/idle instead of "unknown" and
// `herdr agent wait` becomes usable against a scan. The factory returns null
// off-herdr, every write is fail-soft, and the payload carries only counters
// and a fixed phase enum — never a target, finding, path or tool name, since
// that socket is readable by any process running as this user.
const herdrSink = createHerdrEventSink();
if (herdrSink) eventBus.subscribe(herdrSink);
import { resolveInvocation } from "./command-grammar.js";
import { runStartupUpdate } from "./utils/update-check.js";
import { enforceSourceDistFreshness } from "./source-freshness.js";

// The bundle entry is the thin `index.ts` (bundled as dist/0.js); this module is a chunk behind it.
enforceSourceDistFreshness({ entryUrl: process.argv[1] ? pathToFileURL(process.argv[1]).href : import.meta.url });


// Explicit automatic updates finish before command parsing or browser startup.
// Notification-only checks stay in the background; unset settings remain opt-in.
if (!isWorkbenchManagement && !isRemoteBackendClient) await runStartupUpdate(VERSION);

// Command implementations load lazily: only the top-level command being run (see lazy-tree.ts).
async function buildProgram(args: readonly string[]): Promise<Command> {
  const program = createRootProgram();
  program.hook("preAction", (_command, action) => {
    // `scan` too: a key saved with `models connect` or Settings → Models is the model a local scan runs with (an
    // exported key still wins). Before, scan saw only the environment and sent people back to `models connect`.
    const savedKeysApply = action.name() === "web" || (action.name() === "scan" && action.parent === program);
    if (!isWorkbenchManagement && !isRemoteBackendClient && savedKeysApply) {
      Object.assign(process.env, savedConnectionEnvPatch(process.env));
    }
  });
  await registerLazyCommandTree(program, args);
  applyErrorPolicy(program);
  setCrashCommandPaths(commandPathsOf(program));
  return program;
}


// Default to the account-free browser console under both Node and Bun.
async function showWebConsole(): Promise<void> {
  const { registerDashboardCommand } = await import("./commands/dashboard.js");
  const program = new Command();
  registerDashboardCommand(program);
  analyticsPipeline.recordStartup({ command: "web" });
  await program.parseAsync(["web"], { from: "user" });
}

// A console a scan started for itself stops when that scan's process is gone, so its workers stop spending.
installConsoleShutdown();
exitWhenOrphaned();

// Debounce timers are unreferenced; flush the final batch of a short-lived
// command before natural process exit. Hard termination remains best-effort.
process.once("beforeExit", () => {
  void analyticsPipeline.flushNow().catch(() => {});
});

let debugLog: import("./debug-log-install.js").InstalledDebugLog | undefined;

// A rejected command action prints its message and exits 2, not a Node stack trace.
// The stack prints only with ZERO_DEBUG, for debugging.
// Exit at once: a failed action can leave a server or database handle open.
// The anonymous `error_exit` event carries a finite category only (never the message) and is
// flushed within a short budget so the exit is never held up.
function exitWithCommandError(err: unknown): void {
  console.error(errorLine(err instanceof Error ? err.message : String(err), wantsJsonOutput(process.argv), chalk.red));
  if (process.env["ZERO_DEBUG"] && err instanceof Error) console.error(err.stack);
  if (debugLog) {
    debugLog.recordError(err);
    if (process.stderr.isTTY) console.error(chalk.dim(`Debug log: ${debugLog.log.path} (0 logs, 0 feedback)`));
  }
  try {
    // A bad invocation (a wrong flag value) is reported as "usage", apart from commands that failed. Several modules
    // define their own UsageError class, so the name is what is matched.
    const usage = err instanceof UsageError || (err instanceof Error && /UsageError\d*$/.test(err.constructor.name));
    analyticsPipeline.recordLifecycle({ event: "error_exit", error: err, command: crashCommandFromArgv(process.argv), ...(usage ? { category: "usage" } : {}) });
  } catch { /* telemetry never changes the exit */ }
  const exit = () => process.exit(2);
  // Nothing to send (opted out, no destination, source build): exit at once, as before.
  if (!analyticsPipeline.hasPending()) return exit();
  void Promise.race([analyticsPipeline.flushNow().catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, 1500).unref?.())]).then(exit, exit);
}

// ── Entry point ──
// `0 ... | head` closes the pipe while we still write: leave quietly like other Unix tools, not with a stack trace.
for (const stream of [process.stdout, process.stderr]) stream.on("error", (error: NodeJS.ErrnoException) => { if (error.code === "EPIPE") process.exit(0); throw error; });
let userArgs = process.argv.slice(2);
// Hidden A/B switch for the model-visible tool list: `--toolset core|full` (same as ZERO_TOOLSET).
{
  const at = userArgs.indexOf("--toolset");
  const value = at >= 0 ? userArgs[at + 1] : undefined;
  if (value === "core" || value === "full") {
    process.env["ZERO_TOOLSET"] = value;
    userArgs.splice(at, 2);
    process.argv = [process.argv[0], process.argv[1], ...userArgs];
  }
}
// The command grammar becomes the implementation commands (see command-grammar.ts).
userArgs = resolveInvocation(userArgs);
process.argv = [process.argv[0], process.argv[1], ...userArgs];

/** The headless prompt, `-c` and `--resume` run the console command, which is not part of the command tree. */
async function runConsole(args: string[]): Promise<void> {
  process.argv = [process.argv[0], process.argv[1], "console", ...args];
  analyticsPipeline.recordStartup({ command: "console" });
  const { registerConsoleCommand } = await import("./commands/console.js");
  const program = new Command().name(invokedProgramName()).enablePositionalOptions();
  registerConsoleCommand(program);
  program.parseAsync().catch(exitWithCommandError);
}

/** Run the program for `args`, which become the process arguments commander parses. */
async function runProgram(args: string[]): Promise<void> {
  process.argv = [process.argv[0], process.argv[1], ...args];
  // redteam and eval keep a local, redacted debug log under ~/.0/logs (debug-log-install.ts).
  const top = targetTopLevel(args);
  if (top === "redteam" || top === "eval") debugLog = (await import("./debug-log-install.js")).installDebugLog(top, args);
  const program = await buildProgram(args);
  // Only commands in the registered tree can name themselves in the anonymous start event.
  analyticsPipeline.configure({ knownCommandNames: commandPathsOf(program) });
  analyticsPipeline.recordStartup({ command: crashCommandFromArgv(process.argv) });
  program.parseAsync().catch(exitWithCommandError);
}

if (userArgs.length === 0) {
  // Default browser path avoids loading any other command.
  showWebConsole().catch(exitWithCommandError);
} else if (userArgs[0] === "-r" || userArgs[0] === "--resume") {
  // `0 --resume [id]`: resume a saved chat session by id/prefix with a headless prompt.
  await runConsole(["--resume", ...userArgs.slice(1)]);
} else if (userArgs[0] === "-c" || userArgs[0] === "--continue") {
  // `0 -c`: reopen the most recent chat session.
  await runConsole(["--continue", ...userArgs.slice(1)]);
} else if (userArgs[0] === "-p" || userArgs[0] === "--print") {
  // `0 -p "<prompt>"`: one-shot non-interactive query (or read the prompt from piped stdin).
  await runConsole(["--print", ...userArgs.slice(1)]);
} else {
  await runProgram(userArgs);
}
