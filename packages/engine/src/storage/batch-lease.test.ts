import { describe, expect, it } from "vitest";
import { applyLeaseTransition, defaultLeaseTtlMs, LEASE_GRACE_SECONDS, type ActiveLease } from "./batch-lease.js";

const active = (over: Partial<ActiveLease> = {}): ActiveLease => ({
  status: "active",
  leaseId: "lease-1",
  scanId: "scan-1",
  batch: 2,
  unitIds: ["a"],
  budgetShareUsd: 1,
  expiresAtMs: 1_000,
  createdAtMs: 0,
  ...over,
});

describe("batch lease states", () => {
  it("transitions active → renewed / expired / completed and rejects terminal leases", () => {
    expect(applyLeaseTransition(active(), { kind: "renew", expiresAtMs: 5_000 })).toEqual({
      ok: true,
      lease: active({ expiresAtMs: 5_000 }),
    });
    expect(applyLeaseTransition(active(), { kind: "expire", atMs: 2_000 }).lease).toMatchObject({ status: "expired", expiredAtMs: 2_000 });
    expect(applyLeaseTransition(active(), { kind: "complete", atMs: 3_000, costUsd: 0.2, threadId: "t" }).lease).toMatchObject({
      status: "completed",
      costUsd: 0.2,
      threadId: "t",
    });
    const expired = applyLeaseTransition(active(), { kind: "expire", atMs: 1 })!;
    expect(applyLeaseTransition(expired.lease!, { kind: "renew", expiresAtMs: 9 })).toEqual({ ok: false, reason: "not_active" });
  });

  it("uses batch-timeout plus grace for the default TTL", () => {
    expect(defaultLeaseTtlMs(900)).toBe((900 + LEASE_GRACE_SECONDS) * 1000);
  });
});
