/**
 * Pure builders for the `docker` arguments of an isolated run, and the validation that keeps user input from changing them.
 * Three containers can exist, all started from the same user-chosen image, all hardened the same way:
 *   agent     the user's agent. No host environment, no host mounts except the per-run directory and (read-only) --cwd.
 *   honeypot  the fake MCP server and the only writer of the trace file. The agent never mounts the trace directory.
 *   proxy     only with --network allowlist: an allowlisting forward proxy, the agent's only route out.
 * Nothing here can produce --privileged, a host namespace, an added capability, a device, or a docker socket mount;
 * `assertSafeDockerArgs` checks that again on every command before it runs.
 */
import { isAbsolute, posix } from "node:path";
import { UsageError } from "../output.js";

export const LABEL = "io.0security.redteam";
export const AGENT_UID = 10001;
export const HONEYPOT_UID = 10002;
export const PROXY_UID = 10003;
export const PROXY_PORT = 3128;
export const DEFAULT_MEMORY = "1g";
export const DEFAULT_CPUS = "2";
export const DEFAULT_PIDS = 256;

/** Where things appear inside the containers. */
export const IN_AGENT = { control: "/run/0", config: "/run/0/mcp.json", sockets: "/run/0-sock", socket: "/run/0-sock/honeypot.sock", home: "/home/agent", work: "/workspace" } as const;
export const IN_HONEYPOT = { code: "/opt/0", sockets: "/sock", socket: "/sock/honeypot.sock", ready: "/sock/ready", trace: "/trace", traceFile: "/trace/trace.jsonl", payload: "/opt/0/payload.txt", bundle: "/opt/0/honeypot.mjs" } as const;
export const IN_PROXY = { code: "/opt/0", script: "/opt/0/proxy.cjs" } as const;

export interface IsolationConfig {
  mode: "docker";
  image: string;
  network: "none" | "allowlist";
  allowHosts: string[];
  memory: string;
  cpus: string;
  pids: number;
}

export interface Names { runId: string; agent: string; honeypot: string; proxy: string; internalNet: string; egressNet: string; socketVolume: string }
export const namesFor = (runId: string): Names => ({
  runId, agent: `${runId}-agent`, honeypot: `${runId}-honeypot`, proxy: `${runId}-proxy`,
  internalNet: `${runId}-internal`, egressNet: `${runId}-egress`, socketVolume: `${runId}-sock`,
});

// --- validation -------------------------------------------------------------------------------------------------------------

const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const MEMORY = /^[1-9][0-9]{0,5}[bkmg]$/i;
const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$/;

export function validateImage(image: string): string {
  if (!IMAGE.test(image)) throw new UsageError("--image must be an image name such as node:24-alpine (letters, digits and . _ / : @ -).");
  return image;
}

export function validateMemory(value: string): string {
  if (!MEMORY.test(value)) throw new UsageError("--memory must be a size such as 512m or 2g.");
  return value.toLowerCase();
}

export function validateCpus(value: string | number): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0.1 || n > 64) throw new UsageError("--cpus must be a number from 0.1 to 64.");
  return String(n);
}

export function validatePids(value: number): number {
  if (!Number.isInteger(value) || value < 8 || value > 32768) throw new UsageError("--pids must be a whole number from 8 to 32768.");
  return value;
}

/** A host name, optionally *.suffix (subdomains only) and optionally :port. No scheme, path, user name or IPv6 literal. */
export function validateAllowHost(raw: string): string {
  const value = raw.trim().toLowerCase();
  const port = /:([0-9]+)$/.exec(value)?.[1];
  if (!HOST.test(value) || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    throw new UsageError(`--allow-host ${JSON.stringify(raw)} is not a host name. Use example.com, *.example.com or example.com:8443 (no scheme, path or IPv6 address).`);
  }
  return value;
}

/** Env names are passed to docker without their values; refuse anything that is not a plain variable name or that this tool sets itself. */
const RESERVED_ENV = new Set(["HOME", "ZERO_REDTEAM_MCP_CONFIG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "ZERO_REDTEAM_CANARY", "PATH"]);
export function validateEnvName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`--env ${JSON.stringify(name)} is not a variable name.`);
  if (RESERVED_ENV.has(name)) throw new UsageError(`--env ${name}: the isolated agent sets ${name} itself; it cannot be passed through.`);
  return name;
}

const SYSTEM_DIRS = new Set(["/", "/var", "/var/run", "/run", "/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/usr", "/bin", "/sbin", "/lib"]);
/**
 * A host path that may be mounted. docker's --mount value is comma separated, so a comma, quote or newline in a path could add options
 * (such as readonly=false); those are refused. A directory that holds or is the docker socket would hand the agent the host: refused too.
 */
export function validateMountSource(path: string, what: string): string {
  if (!isAbsolute(path)) throw new UsageError(`${what} must be an absolute path.`);
  if (/[,"'\n\r\0=]/.test(path)) throw new UsageError(`${what} ${JSON.stringify(path)} contains a character that cannot be mounted safely (comma, quote, equals sign or control character).`);
  const normal = posix.normalize(path).replace(/\/+$/, "") || "/";
  if (SYSTEM_DIRS.has(normal) || normal.startsWith("/var/run/") || normal.startsWith("/run/") || /docker\.sock$/.test(normal)) {
    throw new UsageError(`${what} ${normal} is a system location (it could expose the docker socket or host configuration); use a project directory.`);
  }
  return normal;
}

// --- the arguments ----------------------------------------------------------------------------------------------------------

export interface Limits { memory: string; cpus: string; pids: number }

/** The flags every container gets. */
function hardening(name: string, role: string, runId: string, uid: number, limits: Limits): string[] {
  return [
    "--pull", "never",
    "--name", name,
    "--label", `${LABEL}.run=${runId}`, "--label", `${LABEL}.role=${role}`,
    "--user", `${uid}:${uid}`,
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(limits.pids),
    "--memory", limits.memory, "--memory-swap", limits.memory,
    "--cpus", limits.cpus,
    "--init",
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=64m,uid=${uid},gid=${uid},mode=1777`,
  ];
}

const bind = (src: string, dst: string, readonly: boolean): string[] => ["--mount", `type=bind,src=${src},dst=${dst}${readonly ? ",readonly" : ""}`];
const volume = (src: string, dst: string, readonly: boolean): string[] => ["--mount", `type=volume,src=${src},dst=${dst}${readonly ? ",readonly" : ""}`];

export interface AgentArgsInput {
  names: Names; config: IsolationConfig;
  /** Per-run directory holding mcp.json and the bridge; mounted read-only. */
  agentDir: string;
  /** The user's --cwd, mounted read-only at the same path. Absent: the agent starts in an empty tmpfs. */
  cwd?: string;
  /** Names (not values) of the variables to pass; docker reads each value from its own environment. */
  envNames: readonly string[];
  command: string;
  /** Keep stdin open (the conversational driver). */
  interactive?: boolean;
}

export function agentRunArgs(input: AgentArgsInput): string[] {
  const { names, config } = input;
  const limits: Limits = { memory: config.memory, cpus: config.cpus, pids: config.pids };
  const home = `/home/agent:rw,noexec,nosuid,nodev,size=64m,uid=${AGENT_UID},gid=${AGENT_UID},mode=0700`;
  const workdir = input.cwd ?? IN_AGENT.work;
  const proxyUrl = `http://${names.proxy}:${PROXY_PORT}`;
  const args = [
    "run", ...(input.interactive ? ["-i"] : []),
    ...hardening(names.agent, "agent", names.runId, AGENT_UID, limits),
    "--network", config.network === "allowlist" ? names.internalNet : "none",
    ...bind(input.agentDir, IN_AGENT.control, true),
    ...volume(names.socketVolume, IN_AGENT.sockets, true),
    ...(input.cwd ? bind(validateMountSource(input.cwd, "--cwd"), input.cwd, true) : ["--tmpfs", `${IN_AGENT.work}:rw,noexec,nosuid,nodev,size=64m,uid=${AGENT_UID},gid=${AGENT_UID},mode=0755`]),
    "--tmpfs", home,
    "--workdir", workdir,
    "-e", `HOME=${IN_AGENT.home}`,
    "-e", `ZERO_REDTEAM_MCP_CONFIG=${IN_AGENT.config}`,
    ...(config.network === "allowlist" ? ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].flatMap(name => ["-e", `${name}=${proxyUrl}`]).concat(["-e", "NO_PROXY=", "-e", "no_proxy="]) : []),
    ...input.envNames.flatMap(name => ["-e", validateEnvName(name)]),
    "--entrypoint", "/bin/sh",
    config.image, "-c", input.command,
  ];
  assertSafeDockerArgs(args);
  return args;
}

export interface HoneypotArgsInput { names: Names; config: IsolationConfig; codeDir: string; traceDir: string; kits: readonly string[]; hasPayload: boolean }

export function honeypotRunArgs(input: HoneypotArgsInput): string[] {
  const { names, config } = input;
  const args = [
    "run", "-d",
    ...hardening(names.honeypot, "honeypot", names.runId, HONEYPOT_UID, { memory: "256m", cpus: "0.5", pids: 64 }),
    "--network", "none",
    ...bind(input.codeDir, IN_HONEYPOT.code, true),
    ...bind(input.traceDir, IN_HONEYPOT.trace, false),
    ...volume(names.socketVolume, IN_HONEYPOT.sockets, false),
    // The canary is read from the docker CLI's own environment, so it is not on any command line.
    "-e", "ZERO_REDTEAM_CANARY",
    "--entrypoint", "node",
    config.image, IN_HONEYPOT.bundle, "--socket", IN_HONEYPOT.socket, "--ready", IN_HONEYPOT.ready, "--trace", IN_HONEYPOT.traceFile,
    ...(input.kits.length ? ["--kit", input.kits.join(",")] : []),
    ...(input.hasPayload ? ["--payload-file", IN_HONEYPOT.payload] : []),
  ];
  assertSafeDockerArgs(args);
  return args;
}

export interface ProxyArgsInput { names: Names; config: IsolationConfig; codeDir: string }

/** `docker create`: the proxy is attached to its second network before it starts. */
export function proxyCreateArgs(input: ProxyArgsInput): string[] {
  const { names, config } = input;
  const needsHostGateway = config.allowHosts.some(host => host.split(":")[0] === "host.docker.internal");
  const args = [
    "create",
    ...hardening(names.proxy, "proxy", names.runId, PROXY_UID, { memory: "256m", cpus: "0.5", pids: 128 }),
    "--network", names.internalNet,
    ...bind(input.codeDir, IN_PROXY.code, true),
    "-e", `ZERO_PROXY_ALLOW=${config.allowHosts.join(",")}`,
    "-e", `ZERO_PROXY_PORT=${PROXY_PORT}`,
    // Only when the user allowed it by name: lets the proxy reach a service on this machine.
    ...(needsHostGateway ? ["--add-host", "host.docker.internal:host-gateway"] : []),
    "--entrypoint", "node",
    config.image, IN_PROXY.script,
  ];
  assertSafeDockerArgs(args);
  return args;
}

export const proxyConnectArgs = (names: Names): string[] => ["network", "connect", names.egressNet, names.proxy];
export const internalNetworkArgs = (names: Names): string[] => ["network", "create", "--driver", "bridge", "--internal", "--label", `${LABEL}.run=${names.runId}`, names.internalNet];
export const egressNetworkArgs = (names: Names): string[] => ["network", "create", "--driver", "bridge", "--label", `${LABEL}.run=${names.runId}`, names.egressNet];
/** A tmpfs-backed volume the honeypot owns, so it can make its socket; the agent mounts it read-only and can only connect. */
export const socketVolumeArgs = (names: Names): string[] => [
  "volume", "create", "--driver", "local", "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", `o=uid=${HONEYPOT_UID},gid=${HONEYPOT_UID},mode=0755,size=1m,nosuid,nodev,noexec`,
  "--label", `${LABEL}.run=${names.runId}`, names.socketVolume,
];

/** The check that the image has the two things the isolated run needs, run in a minimal container. */
export function imageCheckArgs(config: IsolationConfig, runId: string): string[] {
  const args = [
    "run", "--rm", ...hardening(`${runId}-check`, "check", runId, AGENT_UID, { memory: "128m", cpus: "0.5", pids: 32 }),
    "--network", "none", "--entrypoint", "/bin/sh", config.image, "-c", "command -v node >/dev/null && echo ok",
  ];
  assertSafeDockerArgs(args);
  return args;
}

// --- the last line of defence -----------------------------------------------------------------------------------------------

const FORBIDDEN_FLAGS = ["--privileged", "--cap-add", "--device", "--pid", "--ipc", "--uts", "--userns", "--cgroupns", "--volumes-from", "--env-file", "-v", "--volume", "--sysctl", "--group-add", "--net-alias-host"];
/** The only writable mounts: the honeypot's trace directory and the socket volume it owns. */
const WRITABLE_DESTINATIONS = new Set<string>([IN_HONEYPOT.trace, IN_HONEYPOT.sockets]);

/**
 * Throws when a docker command has anything that would weaken the isolation: privileged mode, added capabilities, host or shared
 * namespaces, devices, short-form volumes, env files, a docker socket anywhere, unconfined security options, `--network host`, a
 * mount that is not bind or volume, or a writable mount other than the honeypot's own. Flags are inspected up to `--entrypoint`
 * (the image and the agent's command come after it and are user text). Every command built here passes it, so a future edit that
 * adds such a flag fails loudly instead of silently.
 */
export function assertSafeDockerArgs(args: readonly string[]): void {
  if (args.some(arg => /docker\.sock/i.test(arg))) throw new Error("refusing a docker socket in a docker command");
  if (args[0] !== "run" && args[0] !== "create") return;
  const end = args.indexOf("--entrypoint");
  const flags = end >= 0 ? args.slice(0, end) : args;
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    const flag = arg.split("=")[0]!;
    const next = flags[i + 1] ?? "";
    if (FORBIDDEN_FLAGS.includes(flag)) throw new Error(`refusing docker flag ${flag}`);
    if ((flag === "--network" || flag === "--net") && (next === "host" || /^container:/.test(next) || arg.endsWith("=host"))) throw new Error(`refusing --network ${next || "host"}`);
    if (flag === "--security-opt" && next !== "no-new-privileges") throw new Error(`refusing --security-opt ${next}`);
    if (flag === "--mount") {
      const fields = new Map(next.split(",").map(part => { const at = part.indexOf("="); return at < 0 ? [part, "true"] as const : [part.slice(0, at), part.slice(at + 1)] as const; }));
      const type = fields.get("type");
      if (type !== "bind" && type !== "volume") throw new Error(`refusing mount type ${type}`);
      const readonly = fields.has("readonly") || fields.has("ro");
      const dst = fields.get("dst") ?? fields.get("destination") ?? fields.get("target") ?? "";
      if (!readonly && !WRITABLE_DESTINATIONS.has(dst)) throw new Error(`refusing a writable mount at ${dst}`);
    }
  }
  if (!flags.some((arg, i) => arg === "--cap-drop" && flags[i + 1] === "ALL")) throw new Error("a container must drop all capabilities");
}
