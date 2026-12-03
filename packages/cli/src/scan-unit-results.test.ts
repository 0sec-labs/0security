import { describe, expect, it } from "vitest";
import { scrubFailureText } from "./scan-failure.js";
import { unitFailureFields, unitRecord, unitResultRows } from "./scan-unit-results.js";

const record = unitRecord("stub-model", { skill: "scan", retries: "2" });

describe("unitFailureFields", () => {
  it("redacts secrets from the final error with a synthetic fixture", () => {
    const raw = "OpenAI API error 401: Incorrect API key provided: sk-abcdefghijklmnopqrstuvwxyz Bearer tokensecretvalue123";
    const fields = unitFailureFields({
      reviewed: false, budgetExhausted: false, timedOut: false,
      failure: { cause: "provider_auth", message: scrubFailureText(raw) },
      error: raw,
    }, "failed");
    expect(fields.failureCause).toBe("provider_auth");
    expect(fields.error).toBeDefined();
    expect(fields.error).not.toMatch(/sk-abcdefghijklmnopqrstuvwxyz/);
    expect(fields.error).not.toMatch(/tokensecretvalue123/);
    expect(fields.error).toMatch(/\[redacted\]/);
  });

  it("scrubs file paths and caps a raw error that has no failure class", () => {
    const raw = `ENOENT: open '/Users/ann/work/app/src/db.ts' ${"detail ".repeat(100)}`;
    const fields = unitFailureFields({ reviewed: false, budgetExhausted: false, timedOut: false, error: raw }, "failed");
    expect(fields.error).not.toMatch(/ann|\/Users/);
    expect(fields.error).toContain("[path]/db.ts");
    expect(fields.error!.length).toBeLessThanOrEqual(240 + 3);
    expect(fields.error).toMatch(/\.\.\.$/);
  });

  it("omits failure fields when the unit was reviewed", () => {
    expect(unitFailureFields({
      reviewed: true, budgetExhausted: false, timedOut: false,
      failure: { cause: "provider_connection", message: "dropped" },
    }, "reviewed")).toEqual({});
  });
});

describe("unitResultRows", () => {
  it("carries the failure class and redacted error onto each unit of a failed attempt", () => {
    const rows = unitResultRows({
      scanId: "scan-1",
      units: [{ id: "u1", path: "a.js" }, { id: "u2", path: "b.js" }],
      outcome: {
        threadId: "t1", reviewed: false, costUsd: 0.2, budgetExhausted: false, timedOut: false,
        error: "OpenAI transport failure [UND_ERR_SOCKET]: sk-abcdefghijklmnopqrstuvwxyz closed",
        failure: { cause: "provider_connection", message: scrubFailureText("The model provider dropped the connection: sk-abcdefghijklmnopqrstuvwxyz closed") },
      },
      record,
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:00:01Z",
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ outcome: "failed", failureCause: "provider_connection", costUsd: 0.1 });
      expect(row.error).toBeDefined();
      expect(row.error).not.toMatch(/sk-abcdefghijklmnopqrstuvwxyz/);
    }
  });
});
