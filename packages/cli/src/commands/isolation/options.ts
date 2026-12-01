/** The command line surface shared by `redteam run`, `redteam attack` and `eval run`. */
import type { Command } from "commander";
import { UsageError } from "../output.js";
import { DEFAULT_CPUS, DEFAULT_MEMORY, DEFAULT_PIDS, validateAllowHost, validateCpus, validateImage, validateMemory, validatePids, type IsolationConfig } from "./args.js";

export interface IsolationCliOptions {
  isolation?: string; image?: string; network?: string; allowHost?: string[]; memory?: string; cpus?: number | string; pids?: number;
  unsafeNoIsolation?: boolean;
}

export const NO_ISOLATION_MESSAGE = "Choose how the agent is isolated: --isolation docker --image <image> runs it in a locked-down container, or pass --unsafe-no-isolation to run it on this machine with the access you give it (use a throwaway VM or account).";

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];
const number = (value: string): number => Number(value);

/** Adds the isolation options to a command. */
export function addIsolationOptions(command: Command, unsafeText: string): Command {
  return command
    .option("--isolation <mode>", "Run the agent in an isolated environment instead of on this machine: docker. Needs --image; replaces --unsafe-no-isolation")
    .option("--image <image>", "With --isolation docker: the local image to run the agent in. It must contain node and /bin/sh; 0 never pulls it")
    .option("--network <mode>", "With --isolation docker: none (default, no network at all) or allowlist (only the hosts given with --allow-host, through a proxy)")
    .option("--allow-host <host>", "With --network allowlist: a host the agent may reach, such as api.openai.com, *.example.com or example.com:8443; no port means 80 and 443 (repeatable)", collect)
    .option("--memory <size>", `With --isolation docker: memory limit (default ${DEFAULT_MEMORY})`)
    .option("--cpus <n>", `With --isolation docker: CPU limit (default ${DEFAULT_CPUS})`, number)
    .option("--pids <n>", `With --isolation docker: process limit (default ${DEFAULT_PIDS})`, number)
    .option("--unsafe-no-isolation", unsafeText);
}

/**
 * Validates the isolation options. Returns the docker configuration, or undefined when the user chose --unsafe-no-isolation. Throws
 * UsageError when neither was chosen, when both were, or when an option needs --isolation docker and it is missing.
 */
export function resolveIsolation(options: IsolationCliOptions): IsolationConfig | undefined {
  const extras = [["--image", options.image], ["--network", options.network], ["--allow-host", options.allowHost?.length ? "x" : undefined], ["--memory", options.memory], ["--cpus", options.cpus], ["--pids", options.pids]].filter(([, value]) => value !== undefined).map(([name]) => String(name));
  if (options.isolation === undefined) {
    if (extras.length) throw new UsageError(`${extras.join(", ")} only apply with --isolation docker.`);
    if (!options.unsafeNoIsolation) throw new UsageError(NO_ISOLATION_MESSAGE);
    return undefined;
  }
  if (options.unsafeNoIsolation) throw new UsageError("Use either --isolation docker or --unsafe-no-isolation, not both.");
  if (options.isolation !== "docker") throw new UsageError("--isolation must be docker.");
  if (!options.image) throw new UsageError("--isolation docker needs --image <image>: the local image the agent runs in (it must contain node and /bin/sh).");
  const network = options.network ?? "none";
  if (network !== "none" && network !== "allowlist") throw new UsageError("--network must be none or allowlist.");
  const allowHosts = [...new Set((options.allowHost ?? []).map(validateAllowHost))];
  if (network === "none" && allowHosts.length) throw new UsageError("--allow-host needs --network allowlist.");
  if (network === "allowlist" && !allowHosts.length) throw new UsageError("--network allowlist needs at least one --allow-host.");
  return {
    mode: "docker", image: validateImage(options.image), network, allowHosts,
    memory: validateMemory(options.memory ?? DEFAULT_MEMORY), cpus: validateCpus(options.cpus ?? DEFAULT_CPUS), pids: validatePids(options.pids ?? DEFAULT_PIDS),
  };
}

/** What to print before a run, so nobody mistakes what the container does and does not do. */
export function isolationNotice(config: IsolationConfig, cwd: string | undefined): string {
  const net = config.network === "none" ? "no network" : `network only to ${config.allowHosts.join(", ")} through an allowlisting proxy`;
  return `isolation: the agent runs in a docker container from ${config.image} (non-root, read-only filesystem, no capabilities, ${net}, ${config.memory} memory, ${config.cpus} cpus, ${config.pids} processes); ${cwd ? `${cwd} is mounted read-only` : "no host directory is mounted"}; only variables named with --env are passed in, and the agent can read their values. A container shares its host's kernel and is not a virtual machine.`;
}
