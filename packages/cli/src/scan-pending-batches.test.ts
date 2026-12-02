import { describe, expect, it } from "vitest";
import type { LedgerUnit } from "@0/engine/storage";
import { pendingBatches } from "./scan-batched.js";

const unit = (id: string, batch: number, kind = "http-route"): LedgerUnit => ({ unitId: id, kind, path: `${id}.js`, batch, status: "pending", updatedAt: "" });

describe("pendingBatches", () => {
  it("keeps the pending units of each scan batch together under that batch's own number", () => {
    // Batches 4 and 9 of the scan still have pending units; planning them again would number them 0 and 1 and could merge them.
    const result = pendingBatches([unit("a", 9), unit("b", 4), unit("c", 9), unit("d", 4)]);
    expect(result.map(batch => batch.index)).toEqual([4, 9]);
    expect(result[0]!.units.map(item => item.id)).toEqual(["b", "d"]);
    expect(result[1]!.units.map(item => item.id)).toEqual(["a", "c"]);
  });

  it("makes as many batches as there are batches left, so the count agrees with the ledger", () => {
    const pending = Array.from({ length: 24 }, (_, index) => unit(`u${index}`, index * 2));
    expect(pendingBatches(pending)).toHaveLength(24);
  });

  it("carries the module of the batch", () => {
    const result = pendingBatches([unit("a", 3), unit("b", 3)], { shardOf: () => "svc/api" });
    expect(result[0]).toMatchObject({ index: 3, module: "svc/api" });
  });
});
