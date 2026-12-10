/**
 * Scan-wide sharing of the bash egress proxy (egress-proxy.ts).
 *
 * Executors in the same audit tree share a listener when their effective
 * network policies match. The first Bash call starts the listener, and the
 * last lease to release stops it.
 *
 * It runs when requested by the operator or when a scope is declared. The
 * host can supply a scope in the tool context, or the operator can supply
 * ZERO_EGRESS_SCOPE and ZERO_EGRESS_SCOPE_FILE.
 */
import { readFileSync, statSync } from "node:fs";
import { parseScopeFile } from "../policy/scoped-target.js";
import { resolveEgressProxyConfig } from "../policy/egress-config.js";
import { diag } from "../diagnostics/channel.js";
import { startEgressProxy, type EgressDecision, type EgressProxy } from "./egress-proxy.js";

export interface EgressLeaseHost {
  target: string;
  egressScope?: readonly string[];
  egressAllowHosts?: readonly string[];
}

interface SharedProxy { proxy: Promise<EgressProxy | undefined>; leases: Set<EgressLease> }
const shared = new WeakMap<object, Map<string, SharedProxy>>();

export function egressProxyWanted(host: Pick<EgressLeaseHost, "egressScope">, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.ZERO_EGRESS_PROXY ?? "").trim().toLowerCase();
  return resolveEgressProxyConfig({ env }).enabled && (flag === "floor" || flag === "strict"
    || Boolean(host.egressScope?.length || env.ZERO_EGRESS_SCOPE?.trim() || env.ZERO_EGRESS_SCOPE_FILE?.trim()));
}

function declaredEgressScope(host: EgressLeaseHost, env: NodeJS.ProcessEnv): readonly string[] {
  if (host.egressScope?.length) return host.egressScope;
  const inline = env.ZERO_EGRESS_SCOPE?.split(",").map(entry => entry.trim()).filter(Boolean) ?? [];
  const file = env.ZERO_EGRESS_SCOPE_FILE?.trim();
  if (!file) {
    if (env.ZERO_EGRESS_SCOPE?.trim() && !inline.length) throw new Error("The egress scope contains no destinations.");
    return inline;
  }
  const info = statSync(file);
  if (!info.isFile() || info.size > 64 * 1024) throw new Error("The egress scope file must be a regular file of at most 64 KiB.");
  const entries = [...inline, ...parseScopeFile(readFileSync(file, "utf8"))];
  if (!entries.length) throw new Error("The egress scope file contains no destinations.");
  return entries;
}

/** `host[:port]` of the scan target when it is a URL, host or host:port; undefined for a folder, repo or free text. */
export function targetHostEntry(target: string): string | undefined {
  const text = target.trim();
  if (!text || /\s/.test(text)) return undefined;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    if (!url.hostname || !/^[a-z0-9.[\]:_-]+$/i.test(url.hostname) || !/[.:]|^localhost$/i.test(url.hostname)) return undefined;
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch { return undefined; }
}

export class EgressLease {
  private released = false;
  private active?: { policyKey: string; entry: SharedProxy };
  constructor(
    private readonly key: object,
    private readonly host: EgressLeaseHost,
    private readonly audit: (decision: EgressDecision) => void,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Proxy environment for a bash child, or {} when the proxy is not wanted or failed to start. */
  async shellEnv(): Promise<Record<string, string>> {
    if (this.released || !egressProxyWanted(this.host, this.env)) return {};
    if (!this.active) {
      const target = targetHostEntry(this.host.target);
      const scope = declaredEgressScope(this.host, this.env);
      const config = resolveEgressProxyConfig({
        scope, allowHosts: [...(this.host.egressAllowHosts ?? []), ...(target ? [target] : [])], env: this.env,
      });
      const policyKey = JSON.stringify([config.mode, [...config.scope].sort(), [...config.allowHosts].sort()]);
      let policies = shared.get(this.key);
      if (!policies) shared.set(this.key, policies = new Map());
      let entry = policies.get(policyKey);
      if (!entry) {
        const created: SharedProxy = { leases: new Set(), proxy: Promise.resolve(undefined) };
        created.proxy = startEgressProxy({
          scope: config.scope,
          allowHosts: config.allowHosts,
          onDecision: decision => {
            if (decision.decision === "deny") {
              diag.warn("egress_blocked", `Egress proxy blocked ${decision.host}:${decision.port} (${decision.reason})`, { host: decision.host, port: decision.port, reason: decision.reason, mode: decision.mode });
            }
            const sink = created.leases.values().next().value;
            try { sink?.audit(decision); } catch { /* audit never breaks the proxy */ }
          },
        }).catch(error => {
          if (config.mode === "strict") throw error;
          return undefined;
        });
        policies.set(policyKey, entry = created);
      }
      entry.leases.add(this);
      this.active = { policyKey, entry };
    }
    const proxy = await this.active.entry.proxy;
    return proxy ? { ...proxy.env } : {};
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    if (!this.active) return;
    const { entry, policyKey } = this.active;
    this.active = undefined;
    if (!entry.leases.delete(this) || entry.leases.size > 0) return;
    const policies = shared.get(this.key);
    policies?.delete(policyKey);
    if (!policies?.size) shared.delete(this.key);
    const proxy = await entry.proxy.catch(() => undefined);
    await proxy?.stop().catch(() => undefined);
  }
}
