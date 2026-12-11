/**
 * Scan-wide sharing of the bash egress proxy (egress-proxy.ts).
 *
 * One proxy serves a whole audit tree: every executor that shares an `AuditWorkerTree` (the root and its delegated children)
 * leases the same listener, and the last lease to be released stops it. The proxy starts lazily on the first bash call, so a
 * run that never shells out never opens a socket.
 *
 * It runs by default as a floor (cloud metadata and link-local refused; loopback, private ranges and package registries stay
 * reachable). It is strict when a scope is declared (`ToolContext.egressScope`, `ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE`, or
 * `ZERO_EGRESS_PROXY=strict` with a URL target). `ZERO_EGRESS_PROXY=off` disables it, and so does a vitest run unless
 * `ZERO_EGRESS_PROXY` is set, so unit tests open no socket. A proxy that fails to start is a warning, never a failed run.
 * When it runs, the scan target's own host is always allowed. Allowed decisions are sampled (egress-audit.ts).
 */
import { diag } from "../diagnostics/channel.js";
import { resolveEgressProxyConfig } from "../policy/egress-config.js";
import { resolveDeclaredEgressScope } from "../policy/egress-scope-source.js";
import { createEgressAuditSampler } from "./egress-audit.js";
import { startEgressProxyFromConfig, type EgressDecision, type EgressProxy } from "./egress-proxy.js";

export interface EgressLeaseHost {
  target: string;
  egressScope?: readonly string[];
  egressAllowHosts?: readonly string[];
}

interface SharedProxy { proxy: Promise<EgressProxy | undefined>; leases: Set<EgressLease> }
const shared = new WeakMap<object, SharedProxy>();

/** On by default; `off` always wins; a vitest run (env.VITEST) is off unless ZERO_EGRESS_PROXY or a context scope asks for it. */
export function egressProxyWanted(host: Pick<EgressLeaseHost, "egressScope">, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.ZERO_EGRESS_PROXY ?? "").trim().toLowerCase();
  if (flag && !resolveEgressProxyConfig({ env }).enabled) return false;
  if (flag === "floor" || flag === "strict" || (host.egressScope?.length ?? 0) > 0) return true;
  return !env.VITEST;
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
  constructor(
    private readonly key: object,
    private readonly host: EgressLeaseHost,
    private readonly audit: (decision: EgressDecision) => void,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Proxy environment for a bash child, or {} when the proxy is not wanted or failed to start. */
  async shellEnv(): Promise<Record<string, string>> {
    if (this.released || !egressProxyWanted(this.host, this.env)) return {};
    let entry = shared.get(this.key);
    if (!entry) {
      const target = targetHostEntry(this.host.target);
      const declared = resolveDeclaredEgressScope({ contextScope: this.host.egressScope, targetEntry: target, env: this.env });
      if (declared.warning) diag.warn("egress_proxy", declared.warning);
      const created: SharedProxy = { leases: new Set(), proxy: Promise.resolve(undefined) };
      const record = createEgressAuditSampler(record => {
        const sink = created.leases.values().next().value;
        try { sink?.audit(record); } catch { /* audit never breaks the proxy */ }
      }, this.env);
      const note = resolveEgressProxyConfig({ scope: declared.scope, env: this.env }).note;
      if (note) diag.warn("egress_proxy", note);
      const start = (scope: string[]) => startEgressProxyFromConfig({
        scope,
        allowHosts: [...(this.host.egressAllowHosts ?? []), ...(target ? [target] : [])],
        env: this.env,
        onDecision: decision => {
          if (decision.decision === "deny") {
            diag.warn("egress_blocked", `Egress proxy blocked ${decision.host}:${decision.port} (${decision.reason})`, { host: decision.host, port: decision.port, reason: decision.reason, mode: decision.mode });
          }
          record(decision);
        },
      });
      created.proxy = start(declared.scope).catch(async error => {
        const why = error instanceof Error ? error.message : String(error);
        // A scope that does not parse still gets the floor; only a proxy that cannot listen at all means no proxy.
        if (declared.scope.length) {
          diag.warn("egress_proxy", `Egress scope ignored, running the floor only (${why})`);
          return start([]).catch(() => undefined);
        }
        diag.warn("egress_proxy", `Egress proxy did not start; bash runs without it (${why})`);
        return undefined;
      });
      shared.set(this.key, entry = created);
    }
    entry.leases.add(this);
    const proxy = await entry.proxy;
    return proxy ? { ...proxy.env } : {};
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const entry = shared.get(this.key);
    if (!entry?.leases.delete(this) || entry.leases.size > 0) return;
    shared.delete(this.key);
    await (await entry.proxy)?.stop().catch(() => undefined);
  }
}
