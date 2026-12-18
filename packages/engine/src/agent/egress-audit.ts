/**
 * Quiet audit for the egress proxy. Denials are always recorded. Allowed decisions are aggregated per host:port: the first one
 * is recorded, then the 2nd, 4th, 8th and so on with a running `count`, so a build that makes thousands of registry requests
 * leaves a handful of records. `ZERO_EGRESS_AUDIT=all` records every decision.
 */
import type { EgressDecision } from "../policy/egress-proxy.js";

export type EgressAuditRecord = EgressDecision & { count?: number };

export function createEgressAuditSampler(sink: (record: EgressAuditRecord) => void, env: NodeJS.ProcessEnv = process.env): (decision: EgressDecision) => void {
  const all = (env.ZERO_EGRESS_AUDIT ?? "").trim().toLowerCase() === "all";
  const counts = new Map<string, number>();
  return decision => {
    if (decision.decision === "deny" || all) { sink(decision); return; }
    const key = `${decision.host}:${decision.port}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if ((count & (count - 1)) === 0) sink({ ...decision, count });
  };
}
