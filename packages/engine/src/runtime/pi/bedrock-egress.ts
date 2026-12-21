/**
 * Egress guard for Amazon Bedrock model calls.
 *
 * Every other provider sends through our policy fetch (policy.ts). pi-ai's Bedrock adapter sends through the AWS SDK, which
 * has no fetch hook: pi 1.10 refuses a custom fetch, and it does not let a caller pass a request handler or reach the SDK
 * client. The one request-path setting it does take is a proxy: with `https_proxy` (or `http_proxy`) in the options env, pi
 * builds the client's `NodeHttpHandler` with a proxy agent and hands the same handler to the default credential chain (STS,
 * SSO). So the SDK's own request path goes through the engine's egress proxy (policy/egress-proxy.ts), in strict mode, with
 * an allowlist of the endpoints this route may reach:
 *
 * - the configured Bedrock endpoint (`BEDROCK_BASE_URL`, else `bedrock-runtime.<region>.amazonaws.com`);
 * - for each region in play (`AWS_REGION`/`AWS_DEFAULT_REGION`, the region of an inference-profile ARN or of the endpoint,
 *   us-east-1 as pi's fallback): `bedrock-runtime[-fips]`, `sts`, `oidc` and `portal.sso` on port 443, plus global `sts`;
 * - with `AWS_PROFILE`, whose region and SSO region live in the AWS config file, any `*.amazonaws.com` host on a public
 *   address (a suffix never authorises a private one);
 * - `ZERO_EGRESS_ALLOW_HOSTS`, the operator's own additions.
 *
 * The proxy resolves each host once, checks every address and connects to an address it checked; metadata and link-local
 * addresses are refused even when listed. A refusal is reported as `egress_blocked` (host, port, reason), like the bash
 * proxy, and fails the call with a typed error; `ZERO_EGRESS_AUDIT=all` also reports each allowed host:port.
 *
 * Not covered: the instance-metadata and container credential providers, which the SDK calls directly (169.254.169.254,
 * 169.254.170.2), as listed under bedrock-aws-credentials in the egress inventory. A strict policy cannot be enforced when
 * the operator routes through their own HTTP(S) proxy (the guard cannot chain to it): then Bedrock is refused while an egress
 * scope is declared, and otherwise the operator's proxy is used as before.
 *
 * The operator contracts `ZERO_REQUIRE_REQUEST_ADMISSION=1` and `ZERO_REQUIRE_RETRY_SAFE_RECEIPT=1` live in the policy
 * fetch, which Bedrock never goes through, and pi does not expose the SDK client's retry config (`maxAttempts`). So a
 * Bedrock route cannot honour either flag: while one is set, the call is refused before dispatch with an error naming
 * the flag, instead of silently ignoring the contract (and letting the SDK retry outside our rules).
 */
import { diag } from "../../diagnostics/channel.js";
import { resolveEgressProxyConfig } from "../../policy/egress-config.js";
import { startEgressProxy, type EgressDecision, type EgressProxy } from "../../policy/egress-proxy.js";
import { bedrockRegion } from "../providers/provider-config.js";

export class BedrockEgressError extends Error {
  override readonly name = "BedrockEgressError";
}

/** A Bedrock route was refused because an operator contract flag is set that the AWS SDK path cannot honour. */
export class BedrockOperatorContractError extends Error {
  override readonly name = "BedrockOperatorContractError";
  constructor(readonly flags: readonly string[]) {
    super(`Bedrock cannot honour ${flags.join(" and ")}: those contracts are enforced in the policy fetch, which the AWS SDK path bypasses, and the SDK would retry outside our rules. No request was sent. Unset the flag for Bedrock, or use a provider that sends through the policy fetch.`);
  }
}

const OPERATOR_CONTRACT_FLAGS = ["ZERO_REQUIRE_REQUEST_ADMISSION", "ZERO_REQUIRE_RETRY_SAFE_RECEIPT"] as const;

const PROXY_KEYS = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"] as const;
/** A no_proxy value that matches nothing, so an ambient NO_PROXY cannot route Bedrock around the guard. */
const NO_BYPASS = "0security-bedrock-egress-guard.invalid";

type GuardEvent = { kind: "decision"; decision: EgressDecision } | { kind: "upstream"; host: string; port: number; code?: string };
type GuardListener = (event: GuardEvent) => void;
interface GuardEntry { proxy: Promise<EgressProxy>; listeners: Set<GuardListener> }
const guards = new Map<string, GuardEntry>();
const reported = new Set<string>();

function regionsInPlay(env: Readonly<NodeJS.ProcessEnv>, baseUrl: string, modelId: string): Set<string> {
  const regions = new Set<string>(["us-east-1"]);
  const configured = bedrockRegion(env);
  if (configured) regions.add(configured.toLowerCase());
  const arn = /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/.exec(modelId)?.[1];
  if (arn) regions.add(arn);
  const fromHost = /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/i.exec(hostOf(baseUrl) ?? "")?.[1];
  if (fromHost) regions.add(fromHost.toLowerCase());
  return regions;
}

function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname.toLowerCase(); } catch { return undefined; }
}

/** The hosts a Bedrock route may reach, as egress scope entries (policy/egress-policy.ts syntax). */
export function bedrockEgressScope(env: Readonly<NodeJS.ProcessEnv>, baseUrl: string, modelId: string): string[] {
  const scope = new Set<string>();
  try {
    const url = new URL(baseUrl);
    const port = url.port || (url.protocol === "http:" ? "80" : "443");
    scope.add(`${url.hostname.includes(":") && !url.hostname.startsWith("[") ? `[${url.hostname}]` : url.hostname}:${port}`.toLowerCase());
  } catch { /* an unparsable endpoint adds nothing; the SDK fails on it anyway */ }
  for (const region of regionsInPlay(env, baseUrl, modelId)) {
    if (!/^[a-z0-9-]{1,32}$/.test(region)) continue;
    const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
    for (const service of ["bedrock-runtime", "bedrock-runtime-fips", "sts", "oidc", "portal.sso"]) scope.add(`${service}.${region}.${domain}:443`);
  }
  scope.add("sts.amazonaws.com:443");
  if (env.AWS_PROFILE?.trim()) { scope.add("*.amazonaws.com"); scope.add("*.amazonaws.com.cn"); }
  for (const extra of (env.ZERO_EGRESS_ALLOW_HOSTS ?? "").split(",")) if (extra.trim()) scope.add(extra.trim());
  return [...scope].sort();
}

function operatorProxy(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return PROXY_KEYS.some((key) => Boolean(env[key]?.trim() || process.env[key]?.trim()));
}

function strictScopeDeclared(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return Boolean(env.ZERO_EGRESS_SCOPE?.trim() || env.ZERO_EGRESS_SCOPE_FILE?.trim()) || (env.ZERO_EGRESS_PROXY ?? "").trim().toLowerCase() === "strict";
}

function onDecision(decision: EgressDecision, auditAll: boolean, targetListeners: Set<GuardListener>): void {
  if (decision.decision === "deny") {
    diag.warn("egress_blocked", `Bedrock egress guard blocked ${decision.host}:${decision.port} (${decision.reason})`, { host: decision.host, port: decision.port, reason: decision.reason, mode: decision.mode, provider: "bedrock" });
  } else if (auditAll) {
    diag.info("egress_allowed", `Bedrock egress guard allowed ${decision.host}:${decision.port}`, { host: decision.host, port: decision.port, provider: "bedrock" });
  }
  notify(targetListeners, { kind: "decision", decision });
}

function notify(targetListeners: Set<GuardListener>, event: GuardEvent): void {
  for (const listener of targetListeners) { try { listener(event); } catch { /* a listener never breaks the proxy */ } }
}

export interface BedrockEgressCall {
  /** Env entries to merge into pi's options env: they point the SDK's request handler at the guard. Empty when not guarded. */
  env: Record<string, string>;
  /** Stop attributing refusals to this call. Safe to call twice. */
  release(): void;
}

/**
 * Prepare one Bedrock call. Throws `BedrockEgressError` when a declared egress scope cannot be enforced. `onRefused` receives
 * the typed error for a host the guard refused, or one that failed before answering, while the call is open (the SDK only
 * sees the proxy's 403 or 502).
 */
export async function guardBedrockCall(input: {
  env: Readonly<NodeJS.ProcessEnv>; baseUrl: string; modelId: string; onRefused?: (error: BedrockEgressError) => void;
}): Promise<BedrockEgressCall> {
  const { env } = input;
  const none: BedrockEgressCall = { env: {}, release: () => undefined };
  const contractFlags = OPERATOR_CONTRACT_FLAGS.filter((flag) => env[flag] === "1");
  if (contractFlags.length > 0) throw new BedrockOperatorContractError(contractFlags);
  if (!resolveEgressProxyConfig({ env }).enabled) return none;
  if (operatorProxy(env)) {
    if (strictScopeDeclared(env)) {
      throw new BedrockEgressError("Bedrock requests would go through your HTTP(S) proxy, where the egress allowlist cannot be enforced, and an egress scope is declared. Unset the proxy variables for 0security, or use a model gateway inside your network.");
    }
    if (!reported.has("operator-proxy")) {
      reported.add("operator-proxy");
      diag.info("bedrock_egress_operator_proxy", "Bedrock requests use your HTTP(S) proxy; the 0security egress allowlist does not apply to them.", { provider: "bedrock" });
    }
    return none;
  }
  const scope = bedrockEgressScope(env, input.baseUrl, input.modelId);
  const auditAll = (env.ZERO_EGRESS_AUDIT ?? "").trim().toLowerCase() === "all";
  const key = JSON.stringify([scope, auditAll]);
  let entry = guards.get(key);
  if (!entry) {
    const entryListeners = new Set<GuardListener>();
    const proxyPromise = startEgressProxy({
      scope, unref: true, onDecision: (decision) => onDecision(decision, auditAll, entryListeners),
      onUpstreamFailure: (failure) => notify(entryListeners, { kind: "upstream", ...failure }),
    });
    entry = { proxy: proxyPromise, listeners: entryListeners };
    guards.set(key, entry);
    proxyPromise.catch(() => guards.delete(key));
  }
  let proxy: EgressProxy;
  try { proxy = await entry.proxy; } catch (error) {
    throw new BedrockEgressError(`The Bedrock egress guard could not start, so no request was sent: ${error instanceof Error ? error.message : String(error)}`);
  }
  let listener: GuardListener | undefined;
  if (input.onRefused) {
    const onRefused = input.onRefused;
    listener = (event) => {
      if (event.kind === "upstream") {
        // The SDK only sees the guard's 502; keep the transport failure a direct connection would have shown.
        onRefused(new BedrockEgressError(`Could not reach ${event.host}:${event.port}: connection failed (${event.code ?? "ECONNRESET"}) before any response.`));
      } else if (event.decision.decision === "deny") {
        const { decision } = event;
        onRefused(new BedrockEgressError(`Bedrock request to ${decision.host}:${decision.port} refused by the egress allowlist (${decision.reason}). Set BEDROCK_BASE_URL or AWS_REGION to the endpoint you use, or add the host to ZERO_EGRESS_ALLOW_HOSTS.`));
      }
    };
    entry.listeners.add(listener);
  }
  const activeEntry = entry;
  return {
    env: { https_proxy: proxy.url, http_proxy: proxy.url, no_proxy: NO_BYPASS, NO_PROXY: NO_BYPASS },
    release: () => { if (listener) activeEntry.listeners.delete(listener); },
  };
}

/**
 * Runtime hook for one Bedrock call: drop the fetch pi refuses, point the SDK at the guard through pi's options env, and record
 * a refusal as the call's typed failure. Returns the release for the runtime's `finally`.
 */
export async function applyBedrockEgress(
  options: { fetch?: unknown; env?: Record<string, string> },
  env: Readonly<NodeJS.ProcessEnv>,
  baseUrl: string,
  modelId: string,
  state: { failure?: Error },
): Promise<() => void> {
  delete options.fetch;
  const call = await guardBedrockCall({ env, baseUrl, modelId, onRefused: (error) => { state.failure ??= error; } });
  options.env = { ...options.env, ...call.env };
  return call.release;
}

/** Test seam: stop every guard and forget what was reported. */
export async function resetBedrockEgressForTests(): Promise<void> {
  const running = [...guards.values()];
  guards.clear();
  for (const entry of running) entry.listeners.clear();
  reported.clear();
  await Promise.all(running.map((entry) => entry.proxy.then((proxy) => proxy.stop(), () => undefined)));
}
