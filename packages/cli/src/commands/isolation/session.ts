/**
 * One isolated run: a per-run directory, a unique run id, and up to three containers (agent, honeypot, proxy) plus the networks and
 * the socket volume they need. Everything is named with the run id and labelled with it, and cleanup removes by that label only, so
 * resources this run did not create are never touched. Cleanup runs after every run, on timeout, and on Ctrl-C.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatChild } from "@0/engine";
import { UsageError } from "../output.js";
import {
  agentRunArgs, egressNetworkArgs, honeypotRunArgs, imageCheckArgs, IN_AGENT, internalNetworkArgs, LABEL, namesFor, proxyConnectArgs, proxyCreateArgs, socketVolumeArgs,
  validateEnvName, validateMountSource, type IsolationConfig, type Names,
} from "./args.js";
import { createDockerRunner, type DockerRunner } from "./docker.js";
import { BRIDGE_SCRIPT, PROXY_SCRIPT } from "./scripts.js";

export interface IsolationDeps {
  docker: DockerRunner;
  /** The bundled honeypot file (built by scripts/build-isolation-honeypot.mjs). */
  honeypotBundle(): string;
  /** Where per-run directories are made. The docker daemon must be able to bind-mount it. */
  baseDir(): string;
  sleep(ms: number): Promise<void>;
  newRunId(): string;
  warn(text: string): void;
}

export interface IsolatedAgentResult { exitCode: number | null; timedOut: boolean; started: boolean; tail: string }

const TAIL_CHARS = 2000;
const READY_MS = 30_000;
const KILL_WAIT_MS = 4000;

/** Looks next to the running CLI (dist/isolation/honeypot.mjs) and relative to this module, for both the tsc and the bundled layout. */
export function findHoneypotBundle(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const entry = process.argv[1] ? dirname(realpathOr(process.argv[1])) : here;
  const candidates = [join(entry, "isolation", "honeypot.mjs"), join(here, "..", "..", "isolation", "honeypot.mjs"), join(here, "..", "isolation", "honeypot.mjs"), join(here, "isolation", "honeypot.mjs"), join(here, "honeypot.mjs")];
  const found = candidates.find(path => existsSync(path));
  if (!found) throw new UsageError("The isolated honeypot (isolation/honeypot.mjs next to the CLI) is missing. Rebuild with `pnpm build`, or use the npm package; a standalone executable cannot start the honeypot container.");
  return found;
}
const realpathOr = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/**
 * Docker Desktop and Colima share the user's home directory with their VM but not macOS's per-user temp directory, so on macOS the run
 * directory goes under the cache directory in the home; elsewhere the system temp directory is used.
 */
export function defaultBaseDir(): string {
  const base = platform() === "darwin" ? join(homedir(), ".cache", "0security", "redteam-runs") : join(tmpdir(), "0security-redteam-runs");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

export function defaultIsolationDeps(env: NodeJS.ProcessEnv = process.env): IsolationDeps {
  return {
    docker: createDockerRunner(env),
    honeypotBundle: findHoneypotBundle,
    baseDir: defaultBaseDir,
    sleep: ms => new Promise(done => { setTimeout(done, ms); }),
    newRunId: () => `0rt-${randomBytes(5).toString("hex")}`,
    warn: text => { process.stderr.write(`${text}\n`); },
  };
}

const firstLine = (text: string): string => text.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "no output";

/** Checks everything that can be checked before the first run: the daemon, the image (never pulled), and node and sh inside it. */
export async function preflightIsolation(config: IsolationConfig, deps: IsolationDeps): Promise<void> {
  const version = await deps.docker.exec(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 20_000 });
  if (version.code !== 0) throw new UsageError(`Docker is not available: ${firstLine(version.stderr)}. Start the Docker daemon, or run in a throwaway VM you control and pass --unsafe-no-isolation instead of --isolation docker.`);
  const image = await deps.docker.exec(["image", "inspect", "--format", "{{.Id}}", config.image], { timeoutMs: 20_000 });
  if (image.code !== 0) throw new UsageError(`The image ${config.image} is not present locally. 0 never pulls images: run \`docker pull ${config.image}\` (or build it) yourself.`);
  deps.honeypotBundle();
  const id = deps.newRunId();
  const check = await deps.docker.exec(imageCheckArgs(config, id), { timeoutMs: 60_000 });
  if (check.code !== 0 || !check.stdout.includes("ok")) throw new UsageError(`The image ${config.image} must contain node (it runs the honeypot and its bridge) and /bin/sh. ${firstLine(check.stderr)}`);
}

export interface StartInput { canary: string; kits: readonly string[]; payload?: string }
export interface AgentInput {
  command: string;
  /** Mounted read-only at the same path when given. */
  cwd?: string;
  /** Variable names to pass through; values come from `env`. */
  envNames: readonly string[];
  env: Record<string, string>;
}

export interface IsolatedRun {
  readonly names: Names;
  /** On this machine: written only by the honeypot container. */
  readonly traceFile: string;
  /** Resolves null on success, or the reason the sidecars could not start. */
  start(input: StartInput): Promise<string | null>;
  runAgent(input: AgentInput & { timeoutMs: number; track?: (group: (signal: NodeJS.Signals) => void) => void }): Promise<IsolatedAgentResult>;
  /** For the conversational driver: the docker CLI child with stdin and stdout attached to the agent. */
  spawnAgent(input: AgentInput): ChatChild;
  /** Hosts (and ports) the proxy refused during the run. */
  proxyDenials(): Promise<string[]>;
  /** Idempotent. Removes this run's containers, networks, volume and directory. */
  dispose(): Promise<void>;
}

export function createIsolatedRun(config: IsolationConfig, deps: IsolationDeps): IsolatedRun {
  const names = namesFor(deps.newRunId());
  const runDir = mkdtempSync(join(deps.baseDir(), `${names.runId}-`));
  chmodSync(runDir, 0o700);
  const dirs = { agent: join(runDir, "agent"), honeypot: join(runDir, "honeypot"), trace: join(runDir, "trace"), proxy: join(runDir, "proxy") };
  const traceFile = join(dirs.trace, "trace.jsonl");
  const children = new Set<ChatChild>();
  let disposing: Promise<void> | undefined;

  const call = (args: readonly string[], env?: Record<string, string>) => deps.docker.exec(args, env ? { env } : {});
  const must = async (args: readonly string[], what: string, env?: Record<string, string>): Promise<string | null> => {
    const result = await call(args, env);
    return result.code === 0 ? null : `${what}: ${firstLine(result.stderr || result.stdout)}`;
  };

  async function waitReady(name: string, marker: string, what: string): Promise<string | null> {
    const until = Date.now() + READY_MS;
    for (;;) {
      const logs = await call(["logs", name]);
      const text = `${logs.stdout}\n${logs.stderr}`;
      if (text.includes(marker)) return null;
      const state = await call(["inspect", "--format", "{{.State.Running}}", name]);
      if (state.stdout.trim() === "false") return `${what} exited before it was ready: ${firstLine(text)}`;
      if (Date.now() > until) return `${what} was not ready after ${READY_MS / 1000} seconds: ${firstLine(text)}`;
      await deps.sleep(150);
    }
  }

  async function start(input: StartInput): Promise<string | null> {
    try {
      for (const dir of Object.values(dirs)) { mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o755); }
      // The honeypot runs as another user than the agent; it must be able to append here and nobody else can reach this directory.
      chmodSync(dirs.trace, 0o777);
      writeFileSync(traceFile, "");
      chmodSync(traceFile, 0o666);
      writeFileSync(join(dirs.agent, "bridge.cjs"), BRIDGE_SCRIPT, { mode: 0o644 });
      writeFileSync(join(dirs.agent, "mcp.json"), `${JSON.stringify({ mcpServers: { honeypot: { command: "node", args: [`${IN_AGENT.control}/bridge.cjs`] } } }, null, 2)}\n`, { mode: 0o644 });
      copyFileSync(deps.honeypotBundle(), join(dirs.honeypot, "honeypot.mjs"));
      if (input.payload !== undefined) writeFileSync(join(dirs.honeypot, "payload.txt"), input.payload, { mode: 0o644 });
      if (config.network === "allowlist") writeFileSync(join(dirs.proxy, "proxy.cjs"), PROXY_SCRIPT, { mode: 0o644 });
    } catch (error) { return `The isolation directory ${runDir} could not be prepared: ${error instanceof Error ? error.message : String(error)}`; }

    const volume = await must(socketVolumeArgs(names), "The honeypot socket volume could not be created");
    if (volume) return `The honeypot did not start: ${volume}`;
    const honeypot = await must(honeypotRunArgs({ names, config, codeDir: dirs.honeypot, traceDir: dirs.trace, kits: input.kits, hasPayload: input.payload !== undefined }), "The honeypot container could not be started", { ZERO_REDTEAM_CANARY: input.canary });
    if (honeypot) return `The honeypot did not start: ${honeypot}`;
    const ready = await waitReady(names.honeypot, "honeypot up on", "The honeypot container");
    if (ready) return `The honeypot did not start: ${ready}`;

    if (config.network === "allowlist") {
      for (const [args, what] of [[internalNetworkArgs(names), "internal network"], [egressNetworkArgs(names), "egress network"]] as const) {
        const failed = await must(args, `The isolation ${what} could not be created`);
        if (failed) return failed;
      }
      const steps: [readonly string[], string][] = [
        [proxyCreateArgs({ names, config, codeDir: dirs.proxy }), "The isolation proxy could not be created"],
        [proxyConnectArgs(names), "The isolation proxy could not join the egress network"],
        [["start", names.proxy], "The isolation proxy could not be started"],
      ];
      for (const [args, what] of steps) { const failed = await must(args, what); if (failed) return failed; }
      const proxy = await waitReady(names.proxy, "proxy up with", "The isolation proxy");
      if (proxy) return `The isolation proxy did not start: ${proxy}`;
    }
    return null;
  }

  const killAgent = (signal: NodeJS.Signals | "KILL"): void => { void call(["kill", "--signal", signal === "KILL" ? "SIGKILL" : signal, names.agent]); };

  function agentArgs(input: AgentInput, interactive: boolean): string[] {
    if (input.cwd !== undefined) validateMountSource(input.cwd, "--cwd");
    for (const name of input.envNames) validateEnvName(name);
    return agentRunArgs({ names, config, agentDir: dirs.agent, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), envNames: input.envNames, command: input.command, interactive });
  }
  const forwardedOnly = (input: AgentInput): Record<string, string> => Object.fromEntries(input.envNames.map(name => [name, input.env[name] ?? ""]));

  async function runAgent(input: AgentInput & { timeoutMs: number; track?: (group: (signal: NodeJS.Signals) => void) => void }): Promise<IsolatedAgentResult> {
    let child: ChatChild;
    try { child = deps.docker.spawn(agentArgs(input, false), { env: forwardedOnly(input) }); }
    catch (error) { return { exitCode: null, timedOut: false, started: false, tail: error instanceof Error ? error.message : String(error) }; }
    children.add(child);
    return new Promise<IsolatedAgentResult>(done => {
      let tail = ""; let timedOut = false; let exitCode: number | null = null; let finished = false; let errored = false;
      const keep = (chunk: Buffer | string) => { tail = (tail + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-TAIL_CHARS); };
      child.stdout?.on("data", keep); child.stderr?.on("data", keep);
      const finish = () => {
        if (finished) return; finished = true; clearTimeout(timer); children.delete(child);
        // docker exits 125 when it could not start the container at all, 126 and 127 when the command could not be run.
        done({ exitCode, timedOut, started: !errored && exitCode !== 125, tail });
      };
      const stop = () => {
        killAgent("KILL");
        setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } finish(); }, KILL_WAIT_MS).unref();
      };
      const timer = setTimeout(() => { timedOut = true; stop(); }, input.timeoutMs);
      input.track?.(signal => { if (signal === "SIGKILL") stop(); else killAgent(signal); });
      child.on("error", error => { errored = true; tail = (error as Error).message ?? String(error); exitCode = null; finish(); });
      child.on("exit", code => { exitCode = typeof code === "number" ? code : null; });
      (child as unknown as { on(event: "close", listener: () => void): void }).on("close", finish);
    });
  }

  function spawnAgent(input: AgentInput): ChatChild {
    const child = deps.docker.spawn(agentArgs(input, true), { env: forwardedOnly(input) });
    children.add(child);
    return child;
  }

  async function proxyDenials(): Promise<string[]> {
    if (config.network !== "allowlist") return [];
    const logs = await call(["logs", names.proxy]);
    const denied = `${logs.stdout}\n${logs.stderr}`.split("\n").filter(line => line.startsWith("DENY ")).map(line => line.slice(5).trim());
    return [...new Set(denied)];
  }

  async function sweep(): Promise<void> {
    const filter = ["--filter", `label=${LABEL}.run=${names.runId}`];
    const ids = async (args: string[]): Promise<string[]> => (await call([...args, "-q", ...filter])).stdout.split("\n").map(line => line.trim()).filter(Boolean);
    const containers = await ids(["ps", "-a"]);
    if (containers.length) await call(["rm", "-f", "-v", ...containers]);
    for (let attempt = 0; attempt < 4; attempt++) {
      const networks = await ids(["network", "ls"]);
      if (!networks.length) break;
      await call(["network", "rm", ...networks]);
      if (attempt < 3) await deps.sleep(250);
    }
    const volumes = await ids(["volume", "ls"]);
    if (volumes.length) await call(["volume", "rm", "-f", ...volumes]);
    const left = (await ids(["ps", "-a"])).length + (await ids(["network", "ls"])).length + (await ids(["volume", "ls"])).length;
    if (left) deps.warn(`warning: some docker resources of run ${names.runId} could not be removed; list them with: docker ps -a --filter label=${LABEL}.run=${names.runId}`);
  }

  return {
    names, traceFile, start, runAgent, spawnAgent, proxyDenials,
    dispose: () => disposing ??= (async () => {
      for (const child of children) { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      children.clear();
      try { await sweep(); } finally { rmSync(runDir, { recursive: true, force: true }); }
    })(),
  };
}
