import type { Command } from "commander";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  admitHostedSandbox, collectHostedWorkspace, createHostedSandboxProvider, HOSTED_SANDBOX_NETWORK_NOTES, HOSTED_SANDBOX_PROVIDERS, loadHostedSandboxConfig,
  renderHostedManifest, runInHostedSandbox, saveHostedSandboxConfig, type HostedSandboxProviderId, type HostedSandboxProvider,
} from "@0/engine";
import { sinks, type ConsoleCommandDeps } from "./console-support.js";

const DEFAULT_KEY_ENV: Record<HostedSandboxProviderId, string> = { e2b: "E2B_API_KEY", vercel: "VERCEL_TOKEN", boxd: "BOXD_API_KEY" };

export interface HostedSandboxRunCommandOptions {
  workspace?: string;
  allowHostedSandbox?: string;
  timeoutSeconds?: string;
  dryRun?: boolean;
}

export interface HostedSandboxDeps extends ConsoleCommandDeps {
  /** Tests swap the vendor adapter. */
  provider?: HostedSandboxProvider;
  signal?: AbortSignal;
}

/** Print what would leave, send nothing. Needs no acknowledgement because nothing is sent. */
export async function runHostedSandboxManifest(options: { workspace?: string }, deps: HostedSandboxDeps = {}): Promise<void> {
  const io = sinks(deps);
  try {
    const config = loadHostedSandboxConfig(deps.homeDir);
    const manifest = await collectHostedWorkspace(realpathSync(resolve(options.workspace ?? process.cwd())));
    io.out(renderHostedManifest(manifest, config?.provider ?? "a hosted sandbox"));
    io.out("Nothing was sent.");
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not build the manifest."}`);
    io.exit(1);
  }
}

export async function runHostedSandboxCommand(commandWords: readonly string[], options: HostedSandboxRunCommandOptions, deps: HostedSandboxDeps = {}): Promise<void> {
  const io = sinks(deps);
  const controller = new AbortController();
  const signals: [NodeJS.Signals, number][] = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];
  let signalCode: number | undefined;
  const handlers = signals.map(([name, code]) => { const handler = () => { signalCode = code; controller.abort(); }; process.once(name, handler); return [name, handler] as const; });
  deps.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  try {
    if (!commandWords.length) throw new Error("Give the command to run after --, for example: 0security computers sandbox run --allow-hosted-sandbox e2b -- npm test");
    const config = loadHostedSandboxConfig(deps.homeDir);
    const admission = admitHostedSandbox({ config, acknowledged: options.allowHostedSandbox, env: deps.env ?? process.env });
    const provider = deps.provider ?? createHostedSandboxProvider(admission, deps.env ?? process.env);
    const seconds = options.timeoutSeconds === undefined ? undefined : Number(options.timeoutSeconds);
    if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1)) throw new Error("--timeout-seconds must be a positive whole number.");
    const workspace = realpathSync(resolve(options.workspace ?? process.cwd()));
    io.err(`[0] Hosted sandbox: the files listed below and the command output go to ${admission.config.provider}, a third party. The model and its credentials stay on this machine.`);
    io.err(`[0] Network: ${HOSTED_SANDBOX_NETWORK_NOTES[admission.config.provider]}`);
    const result = await runInHostedSandbox({
      provider, workspace, command: commandWords.join(" "), lifetimeMs: admission.config.lifetimeMs,
      ...(seconds ? { commandTimeoutMs: seconds * 1000 } : {}), signal: controller.signal,
      onManifest: manifest => { io.err(renderHostedManifest(manifest, admission.config.provider)); },
    });
    if (result.stdout) io.out(result.stdout.replace(/\n$/, ""));
    if (result.stderr) io.err(result.stderr.replace(/\n$/, ""));
    if (result.outputTruncated) io.err("[0] Command output was over the 1 MiB per-stream limit; the rest was dropped.");
    io.err(result.destroyed ? "[0] Sandbox destroyed." : `[0] Sandbox destroy not confirmed (${result.destroyError}). It ends when its lifetime cap passes.`);
    io.exit(signalCode ?? (result.timedOut ? 124 : result.exitCode));
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "The hosted sandbox run failed."}`);
    io.exit(signalCode ?? 1);
  } finally {
    for (const [name, handler] of handlers) process.removeListener(name, handler);
  }
}

export function registerHostedSandboxCommands(computers: Command): void {
  const sandbox = computers.command("sandbox").description("Run a command in an opt-in hosted sandbox (E2B, Vercel or boxd). Code and workspace files leave this machine");

  sandbox
    .command("setup")
    .description("Choose the hosted sandbox provider for this machine (operator setting; a repository cannot set it)")
    .requiredOption("--provider <name>", `Provider: ${HOSTED_SANDBOX_PROVIDERS.join(", ")}`)
    .option("--api-key-env <name>", "Environment variable that holds the provider API key (default E2B_API_KEY, VERCEL_TOKEN or BOXD_API_KEY)")
    .option("--lifetime-minutes <n>", "Vendor-side lifetime cap in minutes (default 15, at most 60)")
    .option("--image <name>", "Vendor template (E2B), image (Vercel) or snapshot (boxd); default is the vendor's own")
    .action((opts: { provider: string; apiKeyEnv?: string; lifetimeMinutes?: string; image?: string }) => {
      if (!HOSTED_SANDBOX_PROVIDERS.includes(opts.provider as HostedSandboxProviderId)) throw new Error(`--provider must be one of ${HOSTED_SANDBOX_PROVIDERS.join(", ")}.`);
      const provider = opts.provider as HostedSandboxProviderId;
      const minutes = opts.lifetimeMinutes === undefined ? 15 : Number(opts.lifetimeMinutes);
      saveHostedSandboxConfig({ schemaVersion: 1, provider, apiKeyEnv: opts.apiKeyEnv ?? DEFAULT_KEY_ENV[provider], lifetimeMs: Math.round(minutes * 60_000), ...(opts.image ? { image: opts.image } : {}) });
      process.stdout.write(`Hosted sandbox provider set to ${provider}. Nothing is sent until a run passes --allow-hosted-sandbox ${provider}.\n`);
    });

  sandbox
    .command("manifest")
    .description("List the workspace files a hosted sandbox run would upload. Sends nothing")
    .option("--workspace <path>", "Folder to scope (default: the current folder)")
    .action((opts: { workspace?: string }) => runHostedSandboxManifest(opts));

  sandbox
    .command("run <command...>")
    .description("Upload the scoped workspace to the hosted sandbox, run one command there, then destroy the sandbox")
    .option("--allow-hosted-sandbox <provider>", "Acknowledge that code and workspace files leave this machine for this provider, for this run")
    .option("--workspace <path>", "Folder to scope (default: the current folder)")
    .option("--timeout-seconds <n>", "Wallclock limit for the command")
    .action((words: string[], opts: HostedSandboxRunCommandOptions) => runHostedSandboxCommand(words, opts));
}
