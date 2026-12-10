/**
 * Configuration for the bash egress proxy: whether it runs and in which mode.
 *
 * - `ZERO_EGRESS_PROXY=off` (also `0`, `false`, `no`) disables it.
 * - Otherwise: floor-only (metadata and link-local refused, loopback and private reachable) when the scan declares no scope, strict when it does.
 * - `ZERO_EGRESS_PROXY=floor` forces floor-only even with a scope; `strict` without a scope is refused to a floor (nothing to enforce)
 *   and reported in `note`.
 * - `ZERO_EGRESS_ALLOW_HOSTS` is a comma-separated allowlist (same syntax as scope entries).
 * - The package registries and release hosts in `PACKAGE_REGISTRY_HOSTS` are allowed by default (they matter in strict mode);
 *   `ZERO_EGRESS_ALLOW_REGISTRIES=0` (also `off`, `false`, `no`) drops them.
 */
import { PACKAGE_REGISTRY_HOSTS } from "./egress-policy.js";

export type EgressProxySetting = "off" | "floor" | "strict";

export interface EgressProxyConfig {
  enabled: boolean;
  mode: EgressProxySetting;
  scope: string[];
  allowHosts: string[];
  note?: string;
}

const OFF = new Set(["off", "0", "false", "no", "disabled"]);

export function resolveEgressProxyConfig(input: { scope?: readonly string[]; allowHosts?: readonly string[]; env?: NodeJS.ProcessEnv } = {}): EgressProxyConfig {
  const env = input.env ?? process.env;
  const flag = (env.ZERO_EGRESS_PROXY ?? "").trim().toLowerCase();
  const scope = [...(input.scope ?? [])].map(entry => entry.trim()).filter(Boolean);
  const allowHosts = [
    ...(input.allowHosts ?? []),
    ...(env.ZERO_EGRESS_ALLOW_HOSTS ?? "").split(",").map(entry => entry.trim()).filter(Boolean),
    ...(OFF.has((env.ZERO_EGRESS_ALLOW_REGISTRIES ?? "").trim().toLowerCase()) ? [] : PACKAGE_REGISTRY_HOSTS),
  ];
  if (OFF.has(flag)) return { enabled: false, mode: "off", scope, allowHosts, note: "disabled by ZERO_EGRESS_PROXY" };
  if (flag === "floor") return { enabled: true, mode: "floor", scope: [], allowHosts, note: scope.length ? "ZERO_EGRESS_PROXY=floor ignores the declared scope" : undefined };
  if (flag === "strict" && !scope.length) return { enabled: true, mode: "floor", scope, allowHosts, note: "ZERO_EGRESS_PROXY=strict needs a declared scope; running floor-only" };
  return { enabled: true, mode: scope.length ? "strict" : "floor", scope, allowHosts };
}
