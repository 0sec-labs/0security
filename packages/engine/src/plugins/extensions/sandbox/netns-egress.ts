/**
 * Linux network-namespace egress allowlist for agent runs. Deny by default: the process sees a netns whose only
 * outbound paths are the operator's allowlisted endpoints (typically the model gateway). Used with bubblewrap by
 * entering the netns first, then sharing that already-restricted network (`--share-net`). Not available on macOS;
 * Seatbelt cannot enforce a host list.
 *
 * Requires `ip` (iproute2), iptables, and permission to create network namespaces (root, or passwordless `sudo -n`).
 * Hostnames in the allowlist are resolved once at setup; enforcement is by destination IP (and optional port), so a
 * later DNS change cannot widen the policy.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** One allowlisted destination: host (name or IPv4) and optional TCP port. */
export interface EgressEndpoint { host: string; port?: number }

export interface EgressNetns {
  name: string;
  /** Host-side veth address (the "gateway" from inside the netns). */
  gateway: string;
  /** Peer address assigned inside the netns. */
  peer: string;
  /** Resolved destinations that iptables allows. */
  allowed: ReadonlyArray<{ ip: string; port?: number }>;
  /** Wrap a program so it starts inside this netns. */
  wrap(file: string, args: readonly string[]): { file: string; args: string[] };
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

/** Parse `host` or `host:port` (IPv4 or DNS name). Refuses URLs, wildcards and IPv6. */
export function parseEgressEndpoint(raw: string): { ok: true; value: EgressEndpoint } | { ok: false; error: string } {
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 253) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is empty or too long` };
  if (/[\s/?#@[\]]/.test(s) || s.includes("*") || s.includes("://")) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} must be host or host:port (no URL, no wildcard)` };
  let host = s; let port: number | undefined;
  const colon = s.lastIndexOf(":");
  if (colon > 0 && /^\d+$/.test(s.slice(colon + 1))) {
    port = Number(s.slice(colon + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} has an invalid port` };
    host = s.slice(0, colon);
  }
  if (IPV4_RE.test(host)) {
    if (!net.isIPv4(host) || host.split(".").some(p => Number(p) > 255)) return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is not a valid IPv4 address` };
  } else if (!HOST_RE.test(host) || host.length > 253) {
    return { ok: false, error: `egress endpoint ${JSON.stringify(raw)} is not a valid hostname` };
  }
  return { ok: true, value: port === undefined ? { host } : { host, port } };
}

/** `ZERO_EGRESS_ALLOW=host[:port],...` — empty or unset means no operator allowlist from the env. */
export function parseEgressAllowEnv(env: Readonly<Record<string, string | undefined>> = process.env): { ok: true; value: EgressEndpoint[] | null } | { ok: false; error: string } {
  const raw = env.ZERO_EGRESS_ALLOW?.trim();
  if (!raw) return { ok: true, value: null };
  const parts = raw.split(",").map(p => p.trim()).filter(Boolean);
  if (!parts.length) return { ok: false, error: "ZERO_EGRESS_ALLOW is set but empty; list host or host:port entries, or unset it" };
  const out: EgressEndpoint[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const r = parseEgressEndpoint(p);
    if (!r.ok) return r;
    const key = r.value.port === undefined ? r.value.host : `${r.value.host}:${r.value.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.value);
  }
  return { ok: true, value: out };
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

const resolveIp = (host: string): string => {
  if (net.isIPv4(host)) return host;
  // Prefer getent (no Node DNS sync API in this toolchain); fall back to a one-shot node lookup.
  const getent = which("getent") ?? "/usr/bin/getent";
  if (fs.existsSync(getent)) {
    const r = run(getent, ["ahostsv4", host], 5_000);
    const ip = r.stdout.split(/\s+|\n/).find(p => net.isIPv4(p));
    if (r.ok && ip) return ip;
  }
  const script = `require("dns").lookup(${JSON.stringify(host)},{family:4},(e,a)=>{if(e){console.error(e.message);process.exit(1)}process.stdout.write(a)})`;
  const r = run(process.execPath, ["-e", script], 5_000);
  if (!r.ok || !net.isIPv4(r.stdout)) throw new Error(r.stderr || `DNS lookup failed for ${host}`);
  return r.stdout;
};

const pickSubnet = (): { gateway: string; peer: string; cidr: string } => {
  // 10.76.x.y/30 unique-ish per process; x from pid, y from a free nibble.
  const x = (process.pid + Math.floor(Math.random() * 200)) % 254 + 1;
  const base = `10.76.${x}`;
  const n = (process.pid % 63) * 4;
  const gateway = `${base}.${n + 1}`;
  const peer = `${base}.${n + 2}`;
  return { gateway, peer, cidr: `${base}.${n}/30` };
};

export interface CreateEgressNetnsOptions {
  endpoints: readonly EgressEndpoint[];
  /** Injected for tests. */
  probe?: NetnsProbe;
  env?: Readonly<Record<string, string | undefined>>;
  /** Resolve hostnames (default: dns.lookupSync). */
  resolve?(host: string): string;
}

/** Build a netns whose OUTPUT chain allows only the given endpoints (plus loopback and established replies). */
export function createEgressNetns(options: CreateEgressNetnsOptions): { ok: true; value: EgressNetns } | { ok: false; error: string } {
  const probe = options.probe ?? probeNetnsEgress({ env: options.env, cache: false });
  if (!probe.ok || !probe.runner) return { ok: false, error: `egress netns unavailable: ${probe.detail}` };
  const pathEnv = `${options.env?.PATH ?? process.env.PATH ?? ""}:/usr/sbin:/sbin`;
  const ipBin = which("ip", pathEnv);
  if (!ipBin) return { ok: false, error: "egress netns unavailable: ip (iproute2) not found in PATH" };
  const sudo = probe.runner === "sudo" ? which("sudo", pathEnv) ?? undefined : undefined;
  if (probe.runner === "sudo" && !sudo) return { ok: false, error: "egress netns unavailable: sudo not found in PATH" };
  const runner: Runner = probe.runner === "sudo" ? { kind: "sudo", ip: ipBin, sudo } : { kind: "ip", ip: ipBin };
  const iptablesBin = which("iptables", pathEnv);
  if (!iptablesBin) return { ok: false, error: "egress netns unavailable: iptables not found in PATH" };

  const resolve = options.resolve ?? resolveIp;
  const allowed: { ip: string; port?: number }[] = [];
  const seen = new Set<string>();
  for (const ep of options.endpoints) {
    let ip: string;
    try { ip = resolve(ep.host); } catch (e) { return { ok: false, error: `cannot resolve egress host ${JSON.stringify(ep.host)}: ${e instanceof Error ? e.message : String(e)}` }; }
    if (!net.isIPv4(ip)) return { ok: false, error: `egress host ${JSON.stringify(ep.host)} did not resolve to IPv4` };
    const key = ep.port === undefined ? ip : `${ip}:${ep.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    allowed.push(ep.port === undefined ? { ip } : { ip, port: ep.port });
  }

  const name = `0sec-egr-${process.pid}-${Date.now().toString(36)}`;
  const { gateway, peer, cidr } = pickSubnet();
  const vethHost = `v${name.slice(0, 12)}h`;
  const vethPeer = `v${name.slice(0, 12)}p`;
  const must = (args: readonly string[], label: string): { ok: true } | { ok: false; error: string } => {
    const r = execIp(runner, args);
    if (!r.ok) return { ok: false, error: `egress netns ${label}: ${r.detail}` };
    return { ok: true };
  };
  const runInNs = (args: readonly string[], label: string) => must(["netns", "exec", name, ...args], label);
  const iptInNs = (args: readonly string[], label: string) => runInNs([iptablesBin, ...args], label);

  const hostCmd = (args: readonly string[]): { ok: boolean; stderr: string } => {
    if (probe.runner === "sudo" && sudo) return run(sudo, ["-n", ...args]);
    return run(args[0]!, args.slice(1));
  };
  const deleteHostRules = (): void => {
    hostCmd([iptablesBin, "-t", "nat", "-D", "POSTROUTING", "-s", cidr, "!", "-d", cidr, "-j", "MASQUERADE"]);
    hostCmd([iptablesBin, "-D", "FORWARD", "-i", vethHost, "-j", "ACCEPT"]);
    hostCmd([iptablesBin, "-D", "FORWARD", "-o", vethHost, "-j", "ACCEPT"]);
  };
  const rollback = (): void => {
    deleteHostRules();
    execIp(runner, ["link", "delete", vethHost]);
    execIp(runner, ["netns", "delete", name]);
  };

  try {
    let r = must(["netns", "add", name], "create");
    if (!r.ok) return r;
    r = must(["link", "add", vethHost, "type", "veth", "peer", "name", vethPeer], "veth");
    if (!r.ok) { rollback(); return r; }
    r = must(["link", "set", vethPeer, "netns", name], "move-peer");
    if (!r.ok) { rollback(); return r; }
    r = must(["addr", "add", `${gateway}/30`, "dev", vethHost], "addr-host");
    if (!r.ok) { rollback(); return r; }
    r = must(["link", "set", vethHost, "up"], "up-host");
    if (!r.ok) { rollback(); return r; }
    r = runInNs([ipBin, "addr", "add", `${peer}/30`, "dev", vethPeer], "addr-peer");
    if (!r.ok) { rollback(); return r; }
    r = runInNs([ipBin, "link", "set", vethPeer, "up"], "up-peer");
    if (!r.ok) { rollback(); return r; }
    r = runInNs([ipBin, "link", "set", "lo", "up"], "up-lo");
    if (!r.ok) { rollback(); return r; }
    r = runInNs([ipBin, "route", "add", "default", "via", gateway], "route");
    if (!r.ok) { rollback(); return r; }

    // Forward + MASQUERADE so allowlisted destinations on the host or the public network work.
    if (process.getuid?.() === 0 || probe.runner === "sudo") {
      hostCmd(["sysctl", "-w", "net.ipv4.ip_forward=1"]);
      hostCmd(["sysctl", "-w", `net.ipv4.conf.${vethHost}.rp_filter=0`]);
      const fwdIn = hostCmd([iptablesBin, "-I", "FORWARD", "-i", vethHost, "-j", "ACCEPT"]);
      const fwdOut = hostCmd([iptablesBin, "-I", "FORWARD", "-o", vethHost, "-j", "ACCEPT"]);
      if (!fwdIn.ok || !fwdOut.ok) { rollback(); return { ok: false, error: `egress netns FORWARD: ${(fwdIn.stderr || fwdOut.stderr).split("\n")[0]?.slice(0, 160) || "failed"}` }; }
      // Do not masquerade traffic whose destination is the veth subnet (the host-side gateway address).
      const natAdd = hostCmd([iptablesBin, "-t", "nat", "-A", "POSTROUTING", "-s", cidr, "!", "-d", cidr, "-j", "MASQUERADE"]);
      if (!natAdd.ok) { rollback(); return { ok: false, error: `egress netns NAT: ${natAdd.stderr.split("\n")[0]?.slice(0, 160) || "failed"}` }; }
    }

    r = iptInNs(["-P", "OUTPUT", "DROP"], "policy-drop");
    if (!r.ok) { rollback(); return r; }
    r = iptInNs(["-A", "OUTPUT", "-o", "lo", "-j", "ACCEPT"], "allow-lo");
    if (!r.ok) { rollback(); return r; }
    // Prefer conntrack; fall back to state match on older iptables.
    const est = iptInNs(["-A", "OUTPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"], "allow-established");
    if (!est.ok) {
      r = iptInNs(["-A", "OUTPUT", "-m", "state", "--state", "ESTABLISHED,RELATED", "-j", "ACCEPT"], "allow-established");
      if (!r.ok) { rollback(); return r; }
    }
    for (const a of allowed) {
      const args = a.port === undefined
        ? ["-A", "OUTPUT", "-d", a.ip, "-j", "ACCEPT"]
        : ["-A", "OUTPUT", "-d", a.ip, "-p", "tcp", "--dport", String(a.port), "-j", "ACCEPT"];
      r = iptInNs(args, `allow-${a.ip}${a.port !== undefined ? `:${a.port}` : ""}`);
      if (!r.ok) { rollback(); return r; }
    }
  } catch (e) {
    rollback();
    return { ok: false, error: `egress netns setup failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    deleteHostRules();
    execIp(runner, ["link", "delete", vethHost]);
    execIp(runner, ["netns", "delete", name]);
  };

  // When we entered the netns as root via sudo, drop back to the invoking user before starting the program so
  // bubblewrap's user-namespace binds still see the caller's files.
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const setpriv = which("setpriv", pathEnv);
  const wrap = (file: string, args: readonly string[]): { file: string; args: string[] } => {
    if (probe.runner === "sudo" && sudo) {
      if (setpriv && uid !== undefined && gid !== undefined && uid !== 0) {
        return { file: sudo, args: ["-n", ipBin, "netns", "exec", name, setpriv, `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--", file, ...args] };
      }
      return { file: sudo, args: ["-n", ipBin, "netns", "exec", name, file, ...args] };
    }
    return { file: ipBin, args: ["netns", "exec", name, file, ...args] };
  };

  return { ok: true, value: { name, gateway, peer, allowed, wrap, destroy } };
}

/** Stable string for status lines and approval keys. */
export const formatEgressAllow = (endpoints: readonly EgressEndpoint[]): string =>
  endpoints.map(e => e.port === undefined ? e.host : `${e.host}:${e.port}`).join(",") || "-";

/** Hostname form used when an allowlist is written into a sandbox declaration. */
export function endpointsFromHosts(hosts: readonly string[]): { ok: true; value: EgressEndpoint[] } | { ok: false; error: string } {
  const out: EgressEndpoint[] = [];
  const seen = new Set<string>();
  for (const h of hosts) {
    const r = parseEgressEndpoint(h);
    if (!r.ok) return r;
    const key = r.value.port === undefined ? r.value.host : `${r.value.host}:${r.value.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.value);
  }
  return { ok: true, value: out };
}
