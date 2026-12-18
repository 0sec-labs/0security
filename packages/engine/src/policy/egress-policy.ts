/**
 * Egress policy for the local proxy that model-run shell commands are pointed at (policy/egress-proxy.ts).
 *
 * Two modes:
 * - `floor` (no declared scope, the default): cloud metadata and every link-local or otherwise reserved address are refused.
 *   Loopback and private ranges PASS, because a model legitimately starts an app and curls it, and scans of private-range
 *   targets must keep working. Public hosts pass.
 * - `strict` (a scope is declared): everything outside the scope is refused, loopback and private ranges included, except
 *   hosts in `allowHosts`. The floor still applies on top: a metadata or link-local address is refused even when a scope
 *   entry names it.
 *
 * The decision is split in two so the caller resolves the name once, checks the answers and connects to an address it
 * checked (no second lookup, which defeats DNS rebinding): `checkName` runs before resolving, `checkAddresses` after.
 *
 * Address classification is `classifyAddress` from scoped-target.ts, the one used by `0 probe` and `--target-url`.
 *
 * Scope entries (one string each): `host`, `host:port`, an IP, `[v6]` or `[v6]:port`, a CIDR (`10.1.0.0/16`, `fd00::/8`),
 * `*.example.com` (subdomains only) or `.example.com` (the domain and its subdomains). A scope file parsed with
 * `parseScopeFile` fits as is. A name that matches only by suffix, in the scope or in `allowHosts`, authorises public
 * addresses only; to reach a private address, list the host, the IP or the CIDR.
 */
import { BlockList, isIP } from "node:net";
import { classifyAddress, unmapIp } from "./scoped-target.js";

export class EgressPolicyError extends Error {
  constructor(message: string) { super(message); this.name = "EgressPolicyError"; }
}

export type EgressMode = "floor" | "strict";
export type EgressDenyCode = "metadata" | "reserved" | "private" | "out-of-scope" | "unresolved";
export type EgressVerdict = { allowed: true; reason: string } | { allowed: false; reason: string; code: EgressDenyCode };

/**
 * Package registries and release hosts a model's `pip install`, `npm install`, `cargo`, `go get`, `bundle` or `git clone` needs.
 * Added to `allowHosts` by default (policy/egress-config.ts), so they stay reachable in strict mode; `ZERO_EGRESS_ALLOW_REGISTRIES=0` drops them.
 */
export const PACKAGE_REGISTRY_HOSTS: readonly string[] = [
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org",
  "crates.io", "static.crates.io", "index.crates.io", "repo.maven.apache.org", "repo1.maven.org", "rubygems.org", "index.rubygems.org",
  "github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com",
];

/** Names that are cloud metadata endpoints. Refused before any lookup. */
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata", "instance-data", "instance-data.ec2.internal", "metadata.azure.internal", "metadata.tencentyun.com"]);

interface NameEntry { kind: "name"; host: string; port?: number }
interface SuffixEntry { kind: "suffix"; suffix: string; apex: boolean; port?: number }
interface IpEntry { kind: "ip"; address: string; port?: number }
interface CidrEntry { kind: "cidr"; list: BlockList; family: "ipv4" | "ipv6" }
type Entry = NameEntry | SuffixEntry | IpEntry | CidrEntry;

export interface EgressScope { entries: Entry[]; readonly raw: readonly string[] }

const canonicalHost = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");

/** Split `host:port`, `[v6]:port`, `v6`. */
export function splitHostPort(text: string): { host: string; port?: number } | undefined {
  const value = text.trim();
  let host = value;
  let portText: string | undefined;
  const bracketed = /^\[([0-9a-fA-F:.%]+)\](?::(\d{1,5}))?$/.exec(value);
  if (bracketed) { host = bracketed[1]!; portText = bracketed[2]; }
  else if (isIP(value) === 6) host = value;
  else {
    const colon = value.lastIndexOf(":");
    if (colon !== -1) { host = value.slice(0, colon); portText = value.slice(colon + 1); }
  }
  if (!host) return undefined;
  if (portText !== undefined) {
    const port = Number(portText);
    if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65535) return undefined;
    return { host, port };
  }
  return { host };
}

/** Parse scope entries. Throws `EgressPolicyError` for an entry that is not understood, so a scope never allows more than it says. */
export function parseEgressScope(entries: readonly string[]): EgressScope {
  const parsed: Entry[] = [];
  for (const rawEntry of entries) {
    const text = rawEntry.trim().toLowerCase();
    if (!text) continue;
    const cidr = /^([0-9a-f:.]+)\/(\d{1,3})$/.exec(text);
    if (cidr) {
      const family = isIP(cidr[1]!);
      const prefix = Number(cidr[2]);
      if (!family || prefix > (family === 4 ? 32 : 128)) throw new EgressPolicyError(`Scope entry '${rawEntry}' is not a valid CIDR.`);
      const list = new BlockList();
      list.addSubnet(cidr[1]!, prefix, family === 4 ? "ipv4" : "ipv6");
      parsed.push({ kind: "cidr", list, family: family === 4 ? "ipv4" : "ipv6" });
      continue;
    }
    const wildcard = /^(\*\.|\.)(.+)$/.exec(text);
    const target = splitHostPort(wildcard ? wildcard[2]! : text);
    if (!target) throw new EgressPolicyError(`Scope entry '${rawEntry}' is not a host, IP, CIDR or domain suffix.`);
    const host = canonicalHost(target.host);
    if (wildcard) {
      if (isIP(host) || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || !/\.[a-z][a-z0-9-]*$/.test(host)) throw new EgressPolicyError(`Scope entry '${rawEntry}' is not a usable domain suffix (it needs at least two labels).`);
      parsed.push({ kind: "suffix", suffix: host, apex: wildcard[1] === ".", port: target.port });
    } else if (isIP(host)) parsed.push({ kind: "ip", address: host, port: target.port });
    else if (/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(host)) parsed.push({ kind: "name", host, port: target.port });
    else throw new EgressPolicyError(`Scope entry '${rawEntry}' is not a host, IP, CIDR or domain suffix.`);
  }
  return { entries: parsed, raw: [...entries] };
}

const portOk = (entryPort: number | undefined, port: number) => entryPort === undefined || entryPort === port;

function nameMatch(entries: readonly Entry[], host: string, port: number): "exact" | "suffix" | undefined {
  let found: "exact" | "suffix" | undefined;
  for (const entry of entries) {
    if (entry.kind === "name" && entry.host === host && portOk(entry.port, port)) return "exact";
    if (entry.kind === "suffix" && portOk(entry.port, port) && (host.endsWith(`.${entry.suffix}`) || (entry.apex && host === entry.suffix))) found = "suffix";
  }
  return found;
}

function ipMatch(entries: readonly Entry[], address: string, port: number): boolean {
  const family = isIP(address);
  if (!family) return false;
  const kind = family === 4 ? "ipv4" : "ipv6";
  return entries.some(entry => (entry.kind === "ip" && portOk(entry.port, port) && sameAddress(entry.address, address)) || (entry.kind === "cidr" && entry.family === kind && entry.list.check(address, kind)));
}

function sameAddress(a: string, b: string): boolean {
  const list = new BlockList();
  const family = isIP(a);
  if (!family || family !== isIP(b)) return false;
  list.addAddress(a, family === 4 ? "ipv4" : "ipv6");
  return list.check(b, family === 4 ? "ipv4" : "ipv6");
}

export interface EgressPolicyOptions {
  /** Declared scope: entries or a parsed scope. A non-empty scope turns strict mode on. */
  scope?: readonly string[] | EgressScope;
  /** Hosts always allowed (still never metadata or link-local), for example `PACKAGE_REGISTRY_HOSTS`. Same syntax as scope entries; a suffix entry allows public addresses only. */
  allowHosts?: readonly string[];
}

export interface EgressPolicy {
  readonly mode: EgressMode;
  /** Before resolving: metadata names, and in strict mode names that cannot be authorised. IP literals pass here and are judged by `checkAddresses`. */
  checkName(host: string, port: number): EgressVerdict;
  /** After resolving: every address must pass. Connect only to an address from this list. */
  checkAddresses(host: string, port: number, addresses: readonly string[]): EgressVerdict;
}

export function createEgressPolicy(options: EgressPolicyOptions = {}): EgressPolicy {
  const scope = options.scope === undefined ? undefined : Array.isArray(options.scope) || !("entries" in (options.scope as object)) ? parseEgressScope(options.scope as readonly string[]) : options.scope as EgressScope;
  const scopeEntries = scope?.entries ?? [];
  const allow = parseEgressScope(options.allowHosts ?? []).entries;
  const mode: EgressMode = scopeEntries.length ? "strict" : "floor";

  const checkName = (rawHost: string, port: number): EgressVerdict => {
    const host = canonicalHost(rawHost);
    if (METADATA_HOSTS.has(host)) return { allowed: false, code: "metadata", reason: "cloud metadata endpoint" };
    if (isIP(host)) return { allowed: true, reason: "address literal, judged after the address check" };
    if (mode === "strict" && !nameMatch(allow, host, port) && !nameMatch(scopeEntries, host, port) && !hasIpEntries(scopeEntries) && !hasIpEntries(allow)) return { allowed: false, code: "out-of-scope", reason: "host is outside the declared scope" };
    return { allowed: true, reason: "name not refused before resolution" };
  };

  const checkAddresses = (rawHost: string, port: number, addresses: readonly string[]): EgressVerdict => {
    const host = canonicalHost(rawHost);
    if (METADATA_HOSTS.has(host)) return { allowed: false, code: "metadata", reason: "cloud metadata endpoint" };
    if (!addresses.length) return { allowed: false, code: "unresolved", reason: "host did not resolve" };
    const named = nameMatch(allow, host, port);
    for (const address of addresses) {
      const kind = classifyAddress(address);
      if (kind === "blocked") return { allowed: false, code: isMetadataAddress(address) ? "metadata" : "reserved", reason: `${isMetadataAddress(address) ? "cloud metadata" : "link-local or reserved"} address ${address}` };
      if (named === "exact" || (named === "suffix" && kind === "public") || ipMatch(allow, address, port)) continue;
      const scopeName = nameMatch(scopeEntries, host, port);
      const scoped = ipMatch(scopeEntries, address, port) || scopeName === "exact" || (scopeName === "suffix" && kind === "public");
      if (mode === "strict") {
        if (!scoped) return { allowed: false, code: "out-of-scope", reason: `${address} is outside the declared scope` };
      }
    }
    return { allowed: true, reason: mode === "strict" ? "in declared scope or allowed host" : "not metadata or link-local" };
  };

  return { mode, checkName, checkAddresses };
}

const hasIpEntries = (entries: readonly Entry[]) => entries.some(entry => entry.kind === "ip" || entry.kind === "cidr");

const METADATA_ADDRESSES = ["169.254.169.254", "fd00:ec2::254", "100.100.100.200", "192.0.0.192", "168.63.129.16", "fd20:ce::254"];
function isMetadataAddress(address: string): boolean {
  const bare = unmapIp(address.replace(/^\[|\]$/g, ""));
  return METADATA_ADDRESSES.some(candidate => sameAddress(candidate, bare)) || /^169\.254\./.test(bare);
}
