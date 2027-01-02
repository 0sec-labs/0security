/**
 * Linux network-namespace egress allowlist for agent runs. Deny by default: the process sees a netns whose only
 * outbound paths are the operator's allowlisted endpoints (typically the model gateway). Used with bubblewrap by
 * entering the netns first, then sharing that already-restricted network (`--share-net`). Not available on macOS;
 * Seatbelt cannot enforce a host list.
 *
 * Requires `ip` (iproute2), iptables, sysctl, and permission to create network namespaces (root, or passwordless `sudo -n`)
 * and `setpriv`, so the program runs as the invoking user with no inheritable or ambient capabilities. It refuses to run the program as uid 0.
 * Every entry names a TCP port; the rules allow TCP to that port at that address and nothing else (no UDP, no ICMP).
 * Hostnames in the allowlist are resolved once at setup to every IPv4 address they have then; enforcement is by
 * destination IP and port. Loopback, private, CGNAT and link-local/metadata addresses are refused unless the operator
 * opts in by environment variable; multicast and reserved addresses never. There is no DNS inside the namespace, so a
 * process cannot resolve names, and a name whose addresses rotate (a CDN) can stop working in a long run. IPv6 is off.
 * Host side effects are tagged with the namespace name and undone on teardown; `ip_forward` is restored to its prior
 * value (the namespace name records it, so `sweepStaleEgressNetns` can restore it after a killed process too).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** One allowlisted destination: host (name or IPv4) and a TCP port. A port is required: the rule allows TCP to that port only. */
export interface EgressEndpoint { host: string; port: number }

/**
 * Egress policy for an agent run. Built only from operator config (gateway URL and `ZERO_*` env), never from
 * repository content. `gateway-only` is the default: the configured model endpoint. `allowlist` is an explicit
 * operator list (`ZERO_EGRESS_ALLOW`).
 */
export type AgentEgressPolicy =
  | { mode: "gateway-only"; endpoints: readonly [EgressEndpoint, ...EgressEndpoint[]] }
  | { mode: "allowlist"; endpoints: readonly [EgressEndpoint, ...EgressEndpoint[]] };

/** One blocked outbound attempt from the kernel log for this namespace. */
export interface BlockedEgressAttempt { dest: string }

export interface EgressNetns {
  name: string;
  /** Host-side veth address (the "gateway" from inside the netns). */
  gateway: string;
  /** Peer address assigned inside the netns. */
  peer: string;
  /** Resolved destinations that iptables allows. */
  allowed: ReadonlyArray<{ ip: string; port: number }>;
  /** iptables LOG prefix used for denied packets (for matching `readBlockedAttempts`). */
  logPrefix: string;
  /** Wrap a program so it starts inside this netns. */
  wrap(file: string, args: readonly string[]): { file: string; args: string[] };
  /** Denied destinations logged since setup (kernel log). Empty when the log is unavailable. */
  readBlockedAttempts(): BlockedEgressAttempt[];
  /** Tear down the netns, veth and NAT rule. Best-effort. */
  destroy(): void;
}

export interface NetnsProbe {
  ok: boolean;
  /** How privileged commands run: bare `ip`, or `sudo -n ip`. */
  runner: "ip" | "sudo" | null;
  detail: string;
}

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** Parse `host:port` (IPv4 or DNS name). The port is required. Refuses URLs, wildcards and IPv6. */
export function parseEgressEndpoint(raw: string): { ok: true; value: EgressEndpoint } | { ok: false; error: string } {
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 253) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is empty or too long` };
  if (/[\s/?#@[\]]/.test(s) || s.includes("*") || s.includes("://")) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} must be host or host:port (no URL, no wildcard)` };
  const colon = s.lastIndexOf(":");
  if (colon <= 0 || !/^\d+$/.test(s.slice(colon + 1))) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} needs a TCP port (host:port); an entry without a port is refused` };
  const port = Number(s.slice(colon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} has an invalid port` };
  const host = s.slice(0, colon);
  if (IPV4_RE.test(host)) {
    if (!net.isIPv4(host) || host.split(".").some(p => Number(p) > 255)) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is not a valid IPv4 address` };
  } else if (!HOST_RE.test(host) || host.length > 253) {
    return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is not a valid hostname` };
  }
  return { ok: true, value: { host, port } };
}

export type Ipv4Class = "public" | "private" | "link-local" | "never";

const ipv4Int = (ip: string): number => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
const inCidr = (ip: number, base: string, bits: number): boolean => Math.floor(ip / 2 ** (32 - bits)) === Math.floor(ipv4Int(base) / 2 ** (32 - bits));

/**
 * Where an IPv4 destination sits. `private`: loopback, RFC1918, CGNAT (the host and its LAN, needs ZERO_EGRESS_ALLOW_PRIVATE=1).
 * `link-local`: 169.254.0.0/16, which holds the cloud metadata service (needs ZERO_EGRESS_ALLOW_LINK_LOCAL=1).
 * `never`: unspecified, multicast, reserved, broadcast and benchmarking/protocol-assignment ranges; no opt-in.
 * Documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24) are not routable and count as public here.
 */
export function classifyIpv4(ip: string): Ipv4Class {
  const n = ipv4Int(ip);
  if (inCidr(n, "0.0.0.0", 8) || inCidr(n, "192.0.0.0", 24) || inCidr(n, "192.88.99.0", 24) || inCidr(n, "198.18.0.0", 15) || inCidr(n, "224.0.0.0", 4) || inCidr(n, "240.0.0.0", 4)) return "never";
  if (inCidr(n, "169.254.0.0", 16)) return "link-local";
  if (inCidr(n, "127.0.0.0", 8) || inCidr(n, "10.0.0.0", 8) || inCidr(n, "172.16.0.0", 12) || inCidr(n, "192.168.0.0", 16) || inCidr(n, "100.64.0.0", 10)) return "private";
  return "public";
}

/** Why `ip` may not be allowlisted under this operator environment, or null when it may. */
export function egressDestinationRefusal(ip: string, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const c = classifyIpv4(ip);
  if (c === "public") return null;
  if (c === "never") return `${ip} is a multicast, reserved or unspecified address and can never be allowlisted`;
  if (c === "link-local") return env.ZERO_EGRESS_ALLOW_LINK_LOCAL === "1" ? null : `${ip} is link-local (169.254.0.0/16 holds the cloud metadata service); the operator must set ZERO_EGRESS_ALLOW_LINK_LOCAL=1 to allow it`;
  return env.ZERO_EGRESS_ALLOW_PRIVATE === "1" ? null : `${ip} is a loopback, private or shared-address destination (the host or its LAN); the operator must set ZERO_EGRESS_ALLOW_PRIVATE=1 to allow it`;
}

/** `ZERO_EGRESS_ALLOW=host:port,...` — empty or unset means no operator allowlist from the env. */
export function parseEgressAllowEnv(env: Readonly<Record<string, string | undefined>> = process.env): { ok: true; value: EgressEndpoint[] | null } | { ok: false; error: string } {
  const raw = env.ZERO_EGRESS_ALLOW?.trim();
  if (!raw) return { ok: true, value: null };
  const parts = raw.split(",").map(p => p.trim()).filter(Boolean);
  if (!parts.length) return { ok: false, error: "ZERO_EGRESS_ALLOW is set but empty; list host:port entries, or unset it" };
  const out: EgressEndpoint[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const r = parseEgressEndpoint(p);
    if (!r.ok) return r;
    const key = `${r.value.host}:${r.value.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.value);
  }
  return { ok: true, value: out };
}

/**
 * Turn a model gateway base URL into a single TCP endpoint. https → 443, http → 80 when the URL has no port.
 * Refuses credentials in the URL, non-http(s) schemes and anything that is not a host:port after parsing.
 */
export function endpointFromGatewayUrl(raw: string): { ok: true; value: EgressEndpoint } | { ok: false; error: string } {
  const s = raw.trim();
  if (!s) return { ok: false, error: "model gateway URL is empty" };
  // Bare host:port from ZERO_EGRESS_GATEWAY.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const asEndpoint = parseEgressEndpoint(s.includes(":") ? s : `${s}:443`);
    if (asEndpoint.ok) return asEndpoint;
    return { ok: false, error: `model gateway ${JSON.stringify(raw)} must be an http(s) URL or host:port` };
  }
  let url: URL;
  try { url = new URL(s); } catch { return { ok: false, error: `model gateway ${JSON.stringify(raw)} is not a valid URL` }; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: `model gateway ${JSON.stringify(raw)} must be http or https` };
  if (url.username || url.password) return { ok: false, error: `model gateway ${JSON.stringify(raw)} must not embed credentials` };
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) return { ok: false, error: `model gateway ${JSON.stringify(raw)} has no host` };
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return parseEgressEndpoint(`${host}:${port}`);
}

/**
 * Operator-configured model gateway for agent-run egress. Prefers `ZERO_EGRESS_GATEWAY`, then common provider
 * base-URL env vars. Reads only the supplied env object (never workspace files).
 */
export function operatorGatewayUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  for (const key of ["ZERO_EGRESS_GATEWAY", "OPENAI_BASE_URL", "AZURE_OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "OPENROUTER_BASE_URL", "OPENCODE_BASE_URL", "DEEPSEEK_BASE_URL", "XAI_BASE_URL", "TOGETHER_BASE_URL", "GMI_BASE_URL", "AIAPI_NETWORK_BASE_URL", "VOIGHT_BASE_URL", "Z_AI_BASE_URL", "KIMI_BASE_URL", "QWEN_BASE_URL"]) {
    const v = env[key]?.trim();
    if (v) return v;
  }
  return null;
}

/** `ZERO_EGRESS_DEFAULT=off` in the host environment opts out of the agent-run gateway-only default (the old behaviour). */
export function egressDefaultOff(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.ZERO_EGRESS_DEFAULT?.trim().toLowerCase() === "off";
}

/**
 * Resolve the egress policy for an agent run. Default is gateway-only (the configured model endpoint).
 * `ZERO_EGRESS_ALLOW` replaces that with an explicit operator allowlist. Never reads repository content.
 */
export function resolveAgentRunEgressPolicy(input: {
  gatewayUrl: string;
  env?: Readonly<Record<string, string | undefined>>;
}): { ok: true; value: AgentEgressPolicy } | { ok: false; error: string } {
  const env = input.env ?? process.env;
  const allow = parseEgressAllowEnv(env);
  if (!allow.ok) return allow;
  if (allow.value?.length) {
    const [first, ...rest] = allow.value;
    return { ok: true, value: { mode: "allowlist", endpoints: [first!, ...rest] } };
  }
  const gw = endpointFromGatewayUrl(input.gatewayUrl);
  if (!gw.ok) return gw;
  return { ok: true, value: { mode: "gateway-only", endpoints: [gw.value] } };
}

const BLOCKED_DST_RE = /\bDST=([0-9.]+)(?:\b.*?DPT=(\d+))?/i;

/** Parse iptables LOG lines that carry `prefix` into blocked-attempt records. */
export function parseBlockedEgressLog(text: string, prefix: string): BlockedEgressAttempt[] {
  if (!prefix || !text) return [];
  const out: BlockedEgressAttempt[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes(prefix)) continue;
    const m = BLOCKED_DST_RE.exec(line);
    if (!m) continue;
    const dest = m[2] ? `${m[1]}:${m[2]}` : m[1]!;
    if (seen.has(dest)) continue;
    seen.add(dest);
    out.push({ dest });
  }
  return out;
}

const which = (name: string, pathEnv = process.env.PATH ?? ""): string | null => {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const f = path.join(dir, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  return null;
};

type Runner = { kind: "ip" | "sudo"; ip: string; sudo?: string };

const run = (file: string, args: readonly string[], timeout = 8_000): { ok: boolean; status: number | null; stderr: string; stdout: string } => {
  const r = spawnSync(file, args, { encoding: "utf8", timeout });
  const stderr = (r.stderr || r.error?.message || "").toString().trim();
  const stdout = (r.stdout || "").toString().trim();
  return { ok: r.status === 0, status: r.status, stderr, stdout };
};

const readKernelLog = (): string => {
  const dmesg = which("dmesg") ?? "/usr/bin/dmesg";
  if (fs.existsSync(dmesg)) {
    const r = run(dmesg, ["-T"], 3_000);
    if (r.ok || r.stdout) return r.stdout;
    const viaSudo = which("sudo");
    if (viaSudo) {
      const s = run(viaSudo, ["-n", dmesg, "-T"], 3_000);
      if (s.ok || s.stdout) return s.stdout;
    }
  }
  return "";
};

const withRunner = (runner: Runner, args: readonly string[]): { file: string; args: string[] } =>
  runner.kind === "sudo" ? { file: runner.sudo!, args: ["-n", runner.ip, ...args] } : { file: runner.ip, args: [...args] };

const execIp = (runner: Runner, args: readonly string[]): { ok: boolean; detail: string; stdout: string } => {
  const c = withRunner(runner, args);
  const r = run(c.file, c.args);
  return { ok: r.ok, detail: r.stderr.split("\n")[0]?.slice(0, 160) || (r.ok ? "" : `exit ${r.status}`), stdout: r.stdout };
};

/** Can this host create a throwaway netns for egress filtering? Probes once per process when `cache` is true. */
let cachedProbe: NetnsProbe | undefined;
export function probeNetnsEgress(options: { env?: Readonly<Record<string, string | undefined>>; cache?: boolean } = {}): NetnsProbe {
  if (options.cache !== false && cachedProbe && !options.env) return cachedProbe;
  const env = options.env ?? process.env;
  if (process.platform !== "linux") {
    const p: NetnsProbe = { ok: false, runner: null, detail: "Linux only" };
    if (options.cache !== false && !options.env) cachedProbe = p;
    return p;
  }
  const pathEnv = `${env.PATH ?? process.env.PATH ?? ""}:/usr/sbin:/sbin`;
  const ip = which("ip", pathEnv);
  if (!ip) {
    const p: NetnsProbe = { ok: false, runner: null, detail: "ip (iproute2) not found in PATH" };
    if (options.cache !== false && !options.env) cachedProbe = p;
    return p;
  }
  const iptables = which("iptables", pathEnv);
  if (!iptables) {
    const p: NetnsProbe = { ok: false, runner: null, detail: "iptables not found in PATH" };
    if (options.cache !== false && !options.env) cachedProbe = p;
    return p;
  }
  const tryRunner = (runner: Runner): NetnsProbe | null => {
    const name = `0sec-probe-${process.pid}-${Date.now().toString(36)}`;
    const add = execIp(runner, ["netns", "add", name]);
    if (!add.ok) return null;
    execIp(runner, ["netns", "delete", name]);
    return { ok: true, runner: runner.kind, detail: runner.kind === "sudo" ? "works (via sudo -n)" : "works" };
  };
  let found = tryRunner({ kind: "ip", ip });
  if (!found) {
    const sudo = which("sudo", pathEnv);
    if (sudo) found = tryRunner({ kind: "sudo", ip, sudo });
  }
  const p: NetnsProbe = found ?? { ok: false, runner: null, detail: "cannot create a network namespace (need root or passwordless sudo -n, and kernel netns support)" };
  if (options.cache !== false && !options.env) cachedProbe = p;
  return p;
}
export const resetNetnsEgressProbe = (): void => { cachedProbe = undefined; };

const MAX_IPS_PER_HOST = 16;

/** Every IPv4 address a name resolves to right now (capped). Resolved once, at setup. */
const resolveIps = (host: string): string[] => {
  if (net.isIPv4(host)) return [host];
  const getent = which("getent") ?? "/usr/bin/getent";
  if (fs.existsSync(getent)) {
    const r = run(getent, ["ahostsv4", host], 5_000);
    const ips = [...new Set(r.stdout.split(/\s+/).filter(p => net.isIPv4(p)))];
    if (r.ok && ips.length) return ips.slice(0, MAX_IPS_PER_HOST);
  }
  const script = `require("dns").lookup(${JSON.stringify(host)},{family:4,all:true},(e,a)=>{if(e){console.error(e.message);process.exit(1)}process.stdout.write(a.map(x=>x.address).join("\\n"))})`;
  const r = run(process.execPath, ["-e", script], 5_000);
  const ips = [...new Set(r.stdout.split(/\s+/).filter(p => net.isIPv4(p)))];
  if (!r.ok || !ips.length) throw new Error(r.stderr || `DNS lookup failed for ${host}`);
  return ips.slice(0, MAX_IPS_PER_HOST);
};

/** Everything this feature creates carries this prefix, so a startup sweep can find leftovers. */
export const NETNS_PREFIX = "0sec-egr-";
/** The `-f0`/`-f1` suffix records ip_forward as the run found it, so a sweep after a crash can restore it. */
const NAME_RE = /^0sec-egr-(\d+)-[0-9a-f]+(?:-f([01]))?$/;

const vethNames = (name: string): { host: string; peer: string } => {
  const h = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return { host: `0eh${h}`, peer: `0ep${h}` }; // 11 chars, under the 15-char interface limit
};

/** Blocks of 10.76.0.0/16 (as /30 indices) already used by a host address or route in `text`. */
export function usedSubnetBlocks(text: string): Set<number> {
  const used = new Set<number>();
  for (const m of text.matchAll(/\b10\.76\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?/g)) {
    const start = Number(m[1]) * 256 + Number(m[2]);
    const len = m[3] === undefined ? 32 : Number(m[3]);
    if (len <= 16) { for (let b = 0; b < 16384; b++) used.add(b); continue; }
    const size = 2 ** (32 - len);
    const first = start - (start % size);
    for (let b = first >> 2; b <= (first + size - 1) >> 2; b++) used.add(b);
  }
  return used;
}

const reservedBlocks = new Set<number>();
const blockSubnet = (b: number): { gateway: string; peer: string; cidr: string } => {
  const x = b >> 6; const n = (b & 63) * 4;
  return { gateway: `10.76.${x}.${n + 1}`, peer: `10.76.${x}.${n + 2}`, cidr: `10.76.${x}.${n}/30` };
};

/** Pick a /30 that no host address, route or in-process run uses; null when none is free. */
export function pickFreeBlock(used: ReadonlySet<number>, reserved: ReadonlySet<number>, random: () => number = Math.random): number | null {
  for (let i = 0; i < 64; i++) {
    const b = Math.floor(random() * 16384);
    if (!used.has(b) && !reserved.has(b)) return b;
  }
  for (let b = 0; b < 16384; b++) if (!used.has(b) && !reserved.has(b)) return b;
  return null;
}

type ExecResult = { ok: boolean; status: number | null; stderr: string; stdout: string };
export type NetnsExec = (file: string, args: readonly string[]) => ExecResult;
type BinName = "ip" | "iptables" | "ip6tables" | "sysctl" | "sudo" | "setpriv";

export interface CreateEgressNetnsOptions {
  endpoints: readonly EgressEndpoint[];
  /** Injected for tests: the uid/gid the run starts as (default: this process). */
  ids?: { uid?: number; gid?: number };
  /** Injected for tests. */
  probe?: NetnsProbe;
  env?: Readonly<Record<string, string | undefined>>;
  /** Resolve a hostname to its IPv4 addresses (default: getent, then a node lookup). */
  resolve?(host: string): string | readonly string[];
  /** Injected for tests: runs every ip/iptables/ip6tables/sysctl command. */
  exec?: NetnsExec;
  /** Injected for tests: absolute binary paths, `null` for "not installed". Unset names are looked up in PATH. */
  bins?: Partial<Record<BinName, string | null>>;
  /** Injected for tests. */
  random?: () => number;
  /** Skip the once-per-process sweep of leftovers from crashed runs. */
  sweep?: boolean;
  /** Injected for tests: kernel log text for `readBlockedAttempts`. */
  kernelLog?(): string;
}

const makeBinFinder = (options: { env?: Readonly<Record<string, string | undefined>>; bins?: Partial<Record<BinName, string | null>> }) => {
  const pathEnv = `${options.env?.PATH ?? process.env.PATH ?? ""}:/usr/sbin:/sbin`;
  return (name: BinName): string | null => options.bins && name in options.bins ? options.bins[name] ?? null : which(name, pathEnv);
};

const sudoWrap = (probe: NetnsProbe, sudo: string | undefined, file: string, args: readonly string[]): { file: string; args: string[] } =>
  probe.runner === "sudo" && sudo ? { file: sudo, args: ["-n", file, ...args] } : { file, args: [...args] };

// ip_forward is host-global. Runs in this process share one change and the last one out restores it; a value that
// was already 1 is never touched. Another process changing it concurrently is not coordinated.
const forward = { holders: 0, prev: null as string | null };
export const resetNetnsEgressState = (): void => { forward.holders = 0; forward.prev = null; reservedBlocks.clear(); swept = false; liveNetns.clear(); };

const liveNetns = new Set<() => void>();
let exitHooked = false;
const hookExit = (): void => {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => { for (const d of [...liveNetns]) { try { d(); } catch { /* best effort */ } } });
};

let swept = false;

/** Remove namespaces, veths and host rules left by runs whose process is gone. Returns what it cleaned. */
export function sweepStaleEgressNetns(options: Pick<CreateEgressNetnsOptions, "probe" | "env" | "exec" | "bins"> & { isAlive?(pid: number): boolean } = {}): string[] {
  const probe = options.probe ?? probeNetnsEgress({ env: options.env, cache: false });
  if (!probe.ok || !probe.runner) return [];
  const bin = makeBinFinder(options);
  const ipBin = bin("ip"); const iptables = bin("iptables");
  if (!ipBin) return [];
  const sudo = probe.runner === "sudo" ? bin("sudo") ?? undefined : undefined;
  const exec = options.exec ?? run;
  const priv = (file: string, args: readonly string[]) => { const c = sudoWrap(probe, sudo, file, args); return exec(c.file, c.args); };
  const isAlive = options.isAlive ?? ((pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
  const stale = (name: string): boolean => { const m = NAME_RE.exec(name); return Boolean(m) && Number(m![1]) !== process.pid && !isAlive(Number(m![1])); };

  const names = new Set<string>();
  const live = new Set<string>();
  for (const line of exec(ipBin, ["netns", "list"]).stdout.split("\n")) {
    const n = line.trim().split(/\s+/)[0];
    if (!n || !NAME_RE.test(n)) continue;
    if (stale(n)) names.add(n); else live.add(n);
  }
  const ruleSets: Array<{ table: string[]; chain: string }> = [{ table: [], chain: "FORWARD" }, { table: ["-t", "nat"], chain: "POSTROUTING" }];
  const rules: Array<{ table: string[]; spec: string[]; name: string }> = [];
  if (iptables) {
    for (const rs of ruleSets) {
      for (const line of priv(iptables, [...rs.table, "-S", rs.chain]).stdout.split("\n")) {
        const m = /--comment (0sec-egr-\S+)/.exec(line);
        if (!m || !stale(m[1]!) || !line.startsWith("-A ")) continue;
        names.add(m[1]!);
        rules.push({ table: rs.table, spec: line.split(/\s+/).map(t => t.replace(/^"|"$/g, "")), name: m[1]! });
      }
    }
  }
  for (const r of rules) priv(iptables!, [...r.table, "-D", ...r.spec.slice(1)]);
  // A killed run never restored ip_forward. Put it back to what the run recorded once no other run holds it. While one
  // does, the dead run's (now empty) namespace stays as the record of the original value, and the last run to finish
  // sweeps again (see teardown), so the value is not lost.
  const hold = live.size > 0 || forward.holders > 0;
  const kept = new Set<string>();
  for (const name of names) {
    priv(ipBin, ["link", "delete", vethNames(name).host]);
    if (hold && NAME_RE.exec(name)?.[2] === "0") { kept.add(name); continue; }
    priv(ipBin, ["netns", "delete", name]);
  }
  const sysctl = bin("sysctl");
  const foundOff = [...names].some(n => NAME_RE.exec(n)?.[2] === "0");
  if (sysctl && foundOff && !hold) priv(sysctl, ["-w", "net.ipv4.ip_forward=0"]);
  return [...names].filter(n => !kept.has(n)).sort();
}

/** Build a netns whose OUTPUT chain allows only the given endpoints (plus loopback and established replies). */
export function createEgressNetns(options: CreateEgressNetnsOptions): { ok: true; value: EgressNetns } | { ok: false; error: string } {
  const probe = options.probe ?? probeNetnsEgress({ env: options.env, cache: false });
  if (!probe.ok || !probe.runner) return { ok: false, error: `egress netns unavailable: ${probe.detail}` };
  const bin = makeBinFinder(options);
  const ipBin = bin("ip");
  if (!ipBin) return { ok: false, error: "egress netns unavailable: ip (iproute2) not found in PATH" };
  const sudo = probe.runner === "sudo" ? bin("sudo") ?? undefined : undefined;
  if (probe.runner === "sudo" && !sudo) return { ok: false, error: "egress netns unavailable: sudo not found in PATH" };
  const iptablesBin = bin("iptables");
  if (!iptablesBin) return { ok: false, error: "egress netns unavailable: iptables not found in PATH" };
  const sysctlBin = bin("sysctl");
  if (!sysctlBin) return { ok: false, error: "egress netns unavailable: sysctl not found in PATH (needed to turn IPv6 off inside the namespace)" };
  const ip6tablesBin = bin("ip6tables");
  const exec: NetnsExec = options.exec ?? run;

  // Fail closed before touching the host: the program must not run as root inside the namespace, because root there
  // could rewrite the namespace's own firewall rules.
  const uid = options.ids ? options.ids.uid : typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = options.ids ? options.ids.gid : typeof process.getgid === "function" ? process.getgid() : undefined;
  const setpriv = bin("setpriv");
  if (uid === 0) return { ok: false, error: "egress netns unavailable: 0 is running as root (uid 0), so the sandboxed program would too and could change the namespace's firewall; run 0 as an unprivileged user" };
  if (uid === undefined || gid === undefined) return { ok: false, error: "egress netns unavailable: cannot determine the user id to run the program as" };
  if (!setpriv) return { ok: false, error: "egress netns unavailable: setpriv (util-linux) not found in PATH; without it the program would keep root (under sudo) or the ambient network-admin capabilities of the process that entered the namespace" };

  if (options.sweep !== false && !swept) {
    swept = true;
    try { sweepStaleEgressNetns({ probe, env: options.env, exec: options.exec, bins: options.bins }); } catch { /* best effort */ }
  }

  const resolve = options.resolve ?? resolveIps;
  const env = options.env ?? process.env;
  const allowed: { ip: string; port: number }[] = [];
  const seen = new Set<string>();
  for (const ep of options.endpoints) {
    let found: readonly string[];
    try { const r = resolve(ep.host); found = typeof r === "string" ? [r] : r; } catch (e) { return { ok: false, error: `cannot resolve egress host ${JSON.stringify(ep.host)}: ${e instanceof Error ? e.message : String(e)}` }; }
    if (!found.length || found.some(ip => !net.isIPv4(ip))) return { ok: false, error: `egress host ${JSON.stringify(ep.host)} did not resolve to IPv4` };
    for (const ip of found) {
      const why = egressDestinationRefusal(ip, env);
      if (why) return { ok: false, error: `egress host ${JSON.stringify(ep.host)}: ${why}` };
      const key = `${ip}:${ep.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      allowed.push({ ip, port: ep.port });
    }
  }

  // ip_forward as this run finds it (or as the first run in this process found it), written into the name for the sweep.
  let foundForward = forward.holders > 0 ? forward.prev : null;
  if (foundForward === null) {
    const cur = (() => { const c = sudoWrap(probe, sudo, sysctlBin, ["-n", "net.ipv4.ip_forward"]); return exec(c.file, c.args); })();
    if (!cur.ok) return { ok: false, error: `egress netns ip_forward: ${(cur.stderr || cur.stdout).split("\n")[0]?.slice(0, 160) || `exit ${cur.status}`}` };
    foundForward = cur.stdout.trim();
  }
  const name = `${NETNS_PREFIX}${process.pid}-${Math.floor((options.random ?? Math.random)() * 0xffffff).toString(16).padStart(6, "0")}${Date.now().toString(16).slice(-4)}-f${foundForward === "0" ? 0 : 1}`;
  // iptables --log-prefix is capped at 29 characters; keep a short unique tag from the namespace name.
  const logPrefix = `0egr${name.slice(-10)}: `;
  const { host: vethHost, peer: vethPeer } = vethNames(name);
  const comment = ["-m", "comment", "--comment", name];

  const priv = (file: string, args: readonly string[]): ExecResult => { const c = sudoWrap(probe, sudo, file, args); return exec(c.file, c.args); };
  const first = (r: ExecResult): string => (r.stderr || r.stdout).split("\n")[0]?.slice(0, 160) || `exit ${r.status}`;
  const must = (file: string, args: readonly string[], label: string): { ok: true } | { ok: false; error: string } => {
    const r = priv(file, args);
    return r.ok ? { ok: true } : { ok: false, error: `egress netns ${label}: ${first(r)}` };
  };
  const inNs = (bin: string, args: readonly string[], label: string) => must(ipBin, ["netns", "exec", name, bin, ...args], label);

  let forwardHeld = false;
  const acquireForward = (): { ok: true } | { ok: false; error: string } => {
    if (forward.holders === 0) {
      const cur = priv(sysctlBin, ["-n", "net.ipv4.ip_forward"]);
      if (!cur.ok) return { ok: false, error: `egress netns ip_forward: ${first(cur)}` };
      forward.prev = cur.stdout.trim();
      if (forward.prev !== "1") {
        const set = priv(sysctlBin, ["-w", "net.ipv4.ip_forward=1"]);
        if (!set.ok) { forward.prev = null; return { ok: false, error: `egress netns ip_forward: ${first(set)}` }; }
      }
    }
    forward.holders++; forwardHeld = true;
    return { ok: true };
  };
  const releaseForward = (): void => {
    if (!forwardHeld) return;
    forwardHeld = false;
    if (--forward.holders === 0 && forward.prev === "0") priv(sysctlBin, ["-w", "net.ipv4.ip_forward=0"]);
    if (forward.holders === 0) forward.prev = null;
  };
  // Last run out of this process: pick up a record a sweep had to keep because this run was still alive.
  const sweepAfterLast = (): void => {
    if (forward.holders !== 0) return;
    try { sweepStaleEgressNetns({ probe, env: options.env, exec: options.exec, bins: options.bins }); } catch { /* best effort */ }
  };

  const blocks: number[] = [];
  let gateway = ""; let peer = "";
  let cidr = "";
  const deleteHostRules = (): void => {
    if (cidr) priv(iptablesBin, ["-t", "nat", "-D", "POSTROUTING", "-s", cidr, "!", "-d", cidr, ...comment, "-j", "MASQUERADE"]);
    priv(iptablesBin, ["-D", "FORWARD", "-o", vethHost, ...comment, "-j", "ACCEPT"]);
    priv(iptablesBin, ["-D", "FORWARD", "-i", vethHost, ...comment, "-j", "ACCEPT"]);
  };
  // Reverse of setup, and safe to run twice or after a partial setup: each step tolerates "already gone".
  let torn = false;
  const teardown = (): void => {
    if (torn) return;
    torn = true;
    const forwardWasHeld = forwardHeld;
    liveNetns.delete(teardown);
    deleteHostRules();
    releaseForward();
    priv(ipBin, ["link", "delete", vethHost]);
    priv(ipBin, ["netns", "delete", name]);
    for (const b of blocks) reservedBlocks.delete(b);
    if (forwardWasHeld) sweepAfterLast();
  };
  const fail = (e: { ok: false; error: string }): { ok: false; error: string } => { teardown(); return e; };

  hookExit();
  liveNetns.add(teardown);
  try {
    // A subnet nobody else uses: not on a host address or route, not held by another run in this process.
    for (let attempt = 0; ; attempt++) {
      const used = usedSubnetBlocks(`${exec(ipBin, ["-o", "-4", "addr", "show"]).stdout}\n${exec(ipBin, ["-4", "route", "show"]).stdout}`);
      const b = pickFreeBlock(used, reservedBlocks, options.random);
      if (b === null) return fail({ ok: false, error: "egress netns: no free 10.76.x.y/30 subnet on this host" });
      blocks.push(b); reservedBlocks.add(b);
      ({ gateway, peer, cidr } = blockSubnet(b));
      const add = priv(ipBin, ["netns", "add", name]);
      if (!add.ok) return fail({ ok: false, error: `egress netns create: ${first(add)}` });
      const mk = must(ipBin, ["link", "add", vethHost, "type", "veth", "peer", "name", vethPeer], "veth");
      if (!mk.ok) return fail(mk);
      const mv = must(ipBin, ["link", "set", vethPeer, "netns", name], "move-peer");
      if (!mv.ok) return fail(mv);
      const ad = must(ipBin, ["addr", "add", `${gateway}/30`, "dev", vethHost], "addr-host");
      if (!ad.ok) return fail(ad);
      // Another process may have picked the same block between the check and the add: look again, retry if so.
      const again = usedSubnetBlocks(exec(ipBin, ["-o", "-4", "addr", "show"]).stdout.split("\n").filter(l => !l.includes(vethHost)).join("\n"));
      if (!again.has(b)) break;
      if (attempt >= 3) return fail({ ok: false, error: "egress netns: subnet collision with another run, giving up" });
      deleteHostRules(); priv(ipBin, ["link", "delete", vethHost]); priv(ipBin, ["netns", "delete", name]);
    }

    // IPv6 off inside the namespace before anything else: only IPv4 is allowlisted, and the veth would otherwise
    // get a link-local address that reaches host services listening on `::`.
    for (const key of ["net.ipv6.conf.all.disable_ipv6", "net.ipv6.conf.default.disable_ipv6"]) {
      const r = inNs(sysctlBin, ["-w", `${key}=1`], "ipv6-off");
      if (!r.ok) return fail(r);
    }
    let r = must(ipBin, ["link", "set", vethHost, "up"], "up-host");
    if (!r.ok) return fail(r);
    r = inNs(ipBin, ["addr", "add", `${peer}/30`, "dev", vethPeer], "addr-peer");
    if (!r.ok) return fail(r);
    r = inNs(ipBin, ["link", "set", vethPeer, "up"], "up-peer");
    if (!r.ok) return fail(r);
    r = inNs(ipBin, ["link", "set", "lo", "up"], "up-lo");
    if (!r.ok) return fail(r);
    // The peer was moved into the namespace and brought up after the first write: write `all` again so it is off on it too.
    r = inNs(sysctlBin, ["-w", "net.ipv6.conf.all.disable_ipv6=1"], "ipv6-off-peer");
    if (!r.ok) return fail(r);
    r = inNs(ipBin, ["route", "add", "default", "via", gateway], "route");
    if (!r.ok) return fail(r);

    // Forward + MASQUERADE so allowlisted destinations on the host or the public network work.
    const fwd = acquireForward();
    if (!fwd.ok) return fail(fwd);
    priv(sysctlBin, ["-w", `net.ipv4.conf.${vethHost}.rp_filter=0`]);
    r = must(iptablesBin, ["-I", "FORWARD", "-i", vethHost, ...comment, "-j", "ACCEPT"], "FORWARD");
    if (!r.ok) return fail(r);
    r = must(iptablesBin, ["-I", "FORWARD", "-o", vethHost, ...comment, "-j", "ACCEPT"], "FORWARD");
    if (!r.ok) return fail(r);
    // Do not masquerade traffic whose destination is the veth subnet (the host-side gateway address).
    r = must(iptablesBin, ["-t", "nat", "-A", "POSTROUTING", "-s", cidr, "!", "-d", cidr, ...comment, "-j", "MASQUERADE"], "NAT");
    if (!r.ok) return fail(r);

    r = inNs(iptablesBin, ["-P", "OUTPUT", "DROP"], "policy-drop");
    if (!r.ok) return fail(r);
    r = inNs(iptablesBin, ["-A", "OUTPUT", "-o", "lo", "-j", "ACCEPT"], "allow-lo");
    if (!r.ok) return fail(r);
    // Prefer conntrack; fall back to state match on older iptables.
    const est = inNs(iptablesBin, ["-A", "OUTPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"], "allow-established");
    if (!est.ok) {
      r = inNs(iptablesBin, ["-A", "OUTPUT", "-m", "state", "--state", "ESTABLISHED,RELATED", "-j", "ACCEPT"], "allow-established");
      if (!r.ok) return fail(r);
    }
    for (const a of allowed) {
      r = inNs(iptablesBin, ["-A", "OUTPUT", "-d", a.ip, "-p", "tcp", "--dport", String(a.port), "-j", "ACCEPT"], `allow-${a.ip}:${a.port}`);
      if (!r.ok) return fail(r);
    }
    // Non-terminating LOG, then the chain policy DROP: denied packets appear in the kernel log for the operator.
    // Best-effort: a host without xt_LOG still gets the allowlist; readBlockedAttempts then returns nothing.
    inNs(iptablesBin, ["-A", "OUTPUT", "-j", "LOG", "--log-prefix", logPrefix, "--log-level", "4"], "log-deny");
    // Belt and braces for IPv6: a DROP policy where ip6tables exists. The sysctl above is what must succeed.
    if (ip6tablesBin) for (const chain of ["OUTPUT", "INPUT", "FORWARD"]) inNs(ip6tablesBin, ["-P", chain, "DROP"], "ip6-drop");
  } catch (e) {
    return fail({ ok: false, error: `egress netns setup failed: ${e instanceof Error ? e.message : String(e)}` });
  }

  // When we entered the netns as root via sudo, drop back to the invoking user before starting the program so
  // bubblewrap's user-namespace binds still see the caller's files.
  const wrap = (file: string, args: readonly string[]): { file: string; args: string[] } => {
    // Always through setpriv: set the invoking user and group, and clear inheritable, ambient and bounding capabilities and set no-new-privs so the program
    // cannot keep CAP_NET_ADMIN (and could not rewrite the namespace's firewall) whichever runner entered the namespace.
    const drop = [setpriv, `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs", "--", file, ...args];
    if (probe.runner === "sudo" && sudo) return { file: sudo, args: ["-n", ipBin, "netns", "exec", name, ...drop] };
    return { file: ipBin, args: ["netns", "exec", name, ...drop] };
  };

  const readBlockedAttempts = (): BlockedEgressAttempt[] =>
    parseBlockedEgressLog((options.kernelLog ?? readKernelLog)(), logPrefix);

  return { ok: true, value: { name, gateway, peer, allowed, logPrefix, wrap, readBlockedAttempts, destroy: teardown } };
}

/** Stable string for status lines and approval keys. */
export const formatEgressAllow = (endpoints: readonly EgressEndpoint[]): string =>
  endpoints.map(e => `${e.host}:${e.port}`).join(",") || "-";

/** Resolved destinations for the run status line, e.g. `203.0.113.5:443,203.0.113.6:443`. */
export const formatResolvedEgress = (allowed: ReadonlyArray<{ ip: string; port: number }>): string =>
  allowed.map(a => `${a.ip}:${a.port}`).join(",") || "(none)";

/** Hostname form used when an allowlist is written into a sandbox declaration. */
export function endpointsFromHosts(hosts: readonly string[]): { ok: true; value: EgressEndpoint[] } | { ok: false; error: string } {
  const out: EgressEndpoint[] = [];
  const seen = new Set<string>();
  for (const h of hosts) {
    const r = parseEgressEndpoint(h);
    if (!r.ok) return r;
    const key = `${r.value.host}:${r.value.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.value);
  }
  return { ok: true, value: out };
}
