import { describe, expect, it } from "vitest";
import { createEgressAuditSampler, type EgressAuditRecord } from "./egress-audit.js";
import type { EgressDecision } from "../policy/egress-proxy.js";

const decision = (over: Partial<EgressDecision> = {}): EgressDecision => ({ kind: "connect", host: "pypi.org", port: 443, decision: "allow", reason: "allowed", mode: "floor", ...over });

describe("egress audit sampler", () => {
  it("always records denies and aggregates allows per host:port", () => {
    const out: EgressAuditRecord[] = [];
    const record = createEgressAuditSampler(r => out.push(r), {});
    for (let i = 0; i < 20; i++) record(decision());
    record(decision({ host: "npmjs.org" }));
    record(decision({ decision: "deny", host: "169.254.169.254", port: 80 }));
    record(decision({ decision: "deny", host: "169.254.169.254", port: 80 }));
    expect(out.filter(r => r.decision === "allow" && r.host === "pypi.org").map(r => r.count)).toEqual([1, 2, 4, 8, 16]);
    expect(out.filter(r => r.host === "npmjs.org")).toHaveLength(1);
    expect(out.filter(r => r.decision === "deny")).toHaveLength(2);
  });
  it("ZERO_EGRESS_AUDIT=all records everything", () => {
    const out: EgressAuditRecord[] = [];
    const record = createEgressAuditSampler(r => out.push(r), { ZERO_EGRESS_AUDIT: "all" });
    for (let i = 0; i < 5; i++) record(decision());
    expect(out).toHaveLength(5);
  });
});
