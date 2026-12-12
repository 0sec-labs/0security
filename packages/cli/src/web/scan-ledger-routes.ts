/**
 * Authenticated engine routes for the batch ledger coordinator:
 *   POST /api/scans/<id>/claim
 *   POST /api/scans/<id>/batches/<n>/lease
 *   POST /api/scans/<id>/batches/<n>/result
 *
 * Workers never open the findings database; the coordinator process owns it.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { CoordinatorError, CoverageLedger, LedgerCoordinator, type LedgerCoordinatorOptions } from "@0/engine/storage";
import { WebRequestError, json, readJsonObject, requireControlToken } from "./dashboard-http.js";

/** A result body is refused above this size (findings alone are capped lower inside the coordinator). */
const RESULT_BODY_MAX_BYTES = 1_500_000;

export function parseScanLedgerPath(pathname: string):
  | { scanId: string; action: "claim" }
  | { scanId: string; action: "lease" | "result"; batch: number }
  | null {
  const claim = pathname.match(/^\/api\/scans\/([^/]+)\/claim$/);
  if (claim) return { scanId: decodeURIComponent(claim[1]!), action: "claim" };
  const batch = pathname.match(/^\/api\/scans\/([^/]+)\/batches\/(\d+)\/(lease|result)$/);
  if (!batch) return null;
  const n = Number(batch[2]);
  if (!Number.isInteger(n) || n < 0) return null;
  return { scanId: decodeURIComponent(batch[1]!), action: batch[3] as "lease" | "result", batch: n };
}

export type ScanLedgerRouteContext = {
  dbPath: string | undefined;
  controlToken: string;
  engineBearer?: string;
  coordinatorOptions?: LedgerCoordinatorOptions;
};

function openCoordinator(dbPath: string | undefined, options?: LedgerCoordinatorOptions): { ledger: CoverageLedger; coordinator: LedgerCoordinator } {
  const ledger = new CoverageLedger(dbPath);
  return { ledger, coordinator: new LedgerCoordinator(ledger, options) };
}

export async function handleScanLedgerRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  ctx: ScanLedgerRouteContext,
): Promise<boolean> {
  const route = parseScanLedgerPath(pathname);
  if (!route) return false;
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return true;
  }
  if (!requireControlToken(req, res, ctx.controlToken, ctx.engineBearer)) return true;

  const { ledger, coordinator } = openCoordinator(ctx.dbPath, ctx.coordinatorOptions);
  try {
    if (route.action === "claim") {
      const body = await readJsonObject<{ gitHead?: string; excludeBatches?: unknown }>(req);
      // Batches a remote worker already finished for its run (a non-transient failure), so it does not take them again.
      let excludeBatches: Set<number> | undefined;
      if (body.excludeBatches !== undefined) {
        if (!Array.isArray(body.excludeBatches) || body.excludeBatches.length > 10_000 || body.excludeBatches.some(n => !Number.isSafeInteger(n) || (n as number) < 0)) throw new WebRequestError("excludeBatches must be a list of batch numbers.", 400);
        excludeBatches = new Set(body.excludeBatches as number[]);
      }
      const { claim, reason } = coordinator.claimOutcome({ scanId: route.scanId, ...(typeof body.gitHead === "string" ? { gitHead: body.gitHead } : {}), ...(excludeBatches ? { excludeBatches } : {}) });
      // "Reserved" tells a worker to wait for live leases to give money back. With none live, nothing will: say so, so a
      // remote worker (which cannot see the others) stops instead of polling forever.
      const shown = reason === "budget_reserved" && ledger.activeLeases(route.scanId).length === 0 ? "budget_exhausted" : reason;
      json(res, 200, {
        ...(shown ? { reason: shown } : {}),
        claim: claim
          ? {
              batch: claim.batch,
              leaseId: claim.leaseId,
              expiresAt: new Date(claim.expiresAtMs).toISOString(),
              expiresAtMs: claim.expiresAtMs,
              budgetShareUsd: claim.budgetShareUsd,
              units: claim.units,
              // For the worker's thread title (batch 3 of 58), as the coordinator's own threads say it.
              totalBatches: new Set(ledger.units(route.scanId).map(unit => unit.batch)).size,
            }
          : null,
      });
      return true;
    }

    if (route.action === "lease") {
      const body = await readJsonObject<{ leaseId?: string }>(req);
      if (typeof body.leaseId !== "string" || !body.leaseId) throw new WebRequestError("leaseId is required.", 400);
      const lease = coordinator.renew({ scanId: route.scanId, batch: route.batch, leaseId: body.leaseId });
      json(res, 200, {
        lease: {
          leaseId: lease.leaseId,
          batch: lease.batch,
          expiresAt: new Date(lease.expiresAtMs).toISOString(),
          expiresAtMs: lease.expiresAtMs,
          budgetShareUsd: lease.budgetShareUsd,
        },
      });
      return true;
    }

    const body = await readJsonObject<{
      leaseId?: string;
      reviewed?: boolean;
      costUsd?: number;
      threadId?: string;
      notOpenedUnitIds?: string[];
      unitIds?: string[];
      failureCause?: string;
      permanent?: unknown;
      findings?: unknown;
    }>(req, RESULT_BODY_MAX_BYTES);
    if (typeof body.leaseId !== "string" || !body.leaseId) throw new WebRequestError("leaseId is required.", 400);
    if (typeof body.reviewed !== "boolean") throw new WebRequestError("reviewed is required.", 400);
    // Fields are passed through as sent: the coordinator rejects wrong types, non-finite or negative costs and oversize findings.
    const outcome = coordinator.result({
      scanId: route.scanId,
      batch: route.batch,
      result: {
        leaseId: body.leaseId,
        reviewed: body.reviewed,
        ...(body.costUsd !== undefined ? { costUsd: body.costUsd } : {}),
        ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
        ...(body.notOpenedUnitIds !== undefined ? { notOpenedUnitIds: body.notOpenedUnitIds } : {}),
        ...(body.unitIds !== undefined ? { unitIds: body.unitIds } : {}),
        ...(body.failureCause !== undefined ? { failureCause: body.failureCause } : {}),
        // A failure the worker knows will not pass on a retry (auth, refusal) parks the units at once.
        ...(body.permanent === true ? { permanent: true } : {}),
        ...(body.findings !== undefined ? { findings: body.findings } : {}),
      },
    });
    json(res, 200, {
      accepted: outcome.accepted,
      unitsMarkedReviewed: outcome.unitsMarkedReviewed,
      lease: outcome.lease,
    });
    return true;
  } catch (error) {
    if (error instanceof CoordinatorError) {
      json(res, error.statusCode, { error: error.message });
      return true;
    }
    if (error instanceof WebRequestError) {
      json(res, error.statusCode, { error: error.message });
      return true;
    }
    throw error;
  } finally {
    ledger.close();
  }
}
