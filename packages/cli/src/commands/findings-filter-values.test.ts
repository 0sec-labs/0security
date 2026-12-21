import { describe, expect, it } from "vitest";
import { UsageError } from "./output.js";
import { normalizeFindingFilters, statusMatches } from "./findings-filter-values.js";

describe("findings filter values", () => {
  it("ignores case and reads common words as what they mean", () => {
    expect(normalizeFindingFilters({ severity: "High", status: "Confirmed", triage: "NEW", scope: "In" })).toEqual({ severity: "high", status: "confirmed", triage: "new", scope: "in" });
    expect(normalizeFindingFilters({ severity: "moderate" }).severity).toBe("medium");
    expect(normalizeFindingFilters({ severity: "Informational" }).severity).toBe("info");
    expect(normalizeFindingFilters({ status: "open" }).status).toBe("open");
    expect(normalizeFindingFilters({ status: "unresolved" }).status).toBe("open");
    expect(normalizeFindingFilters({ status: "false_positive" }).status).toBe("false-positive");
    expect(normalizeFindingFilters({ triage: "untriaged" }).triage).toBe("new");
  });

  it("leaves unset filters unset", () => {
    expect(normalizeFindingFilters({ category: "xss" } as { category: string; severity?: string })).toEqual({ category: "xss" });
  });

  it("rejects anything else as a usage error that lists the values and names the right flag", () => {
    expect(() => normalizeFindingFilters({ severity: "urgent" })).toThrow(UsageError);
    expect(() => normalizeFindingFilters({ severity: "urgent" })).toThrow(/Use one of: critical, high, medium, low, info\./);
    expect(() => normalizeFindingFilters({ status: "new" })).toThrow(/"new" is a triage value: use --triage new\./);
    expect(() => normalizeFindingFilters({ triage: "open" })).toThrow(/"open" is a status value: use --status open\./);
  });

  it("matches open against every status that is not closed", () => {
    for (const status of ["discovered", "verified", "confirmed", "scored", "reported"]) expect(statusMatches("open", status)).toBe(true);
    for (const status of ["fixed", "fixed-pending-merge", "false-positive"]) expect(statusMatches("open", status)).toBe(false);
    expect(statusMatches(undefined, "fixed")).toBe(true);
    expect(statusMatches("fixed", "fixed")).toBe(true);
    expect(statusMatches("fixed", "confirmed")).toBe(false);
  });
});
