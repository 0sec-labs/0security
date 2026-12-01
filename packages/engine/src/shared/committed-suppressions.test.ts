import { describe, expect, it } from "vitest";
import { findSuppression, parseSuppressions, stringifySuppressions, suppressionActive, type CommittedSuppression } from "./committed-suppressions.js";

const entry: CommittedSuppression = { path: "src/users.ts", line: 12, category: "sql-injection", reason: "Input is an enum upstream", approver: "dana", created: "2026-12-01", expires: "2027-02-01" };
const NOW = Date.parse("2026-12-15T00:00:00Z");
const finding = (over: Record<string, unknown> = {}) => ({ category: "sql-injection", title: "SQL injection", reviewAnnotation: { path: "src/users.ts", startLine: 14 }, ...over });

describe("parseSuppressions", () => {
  it("round-trips a valid file", () => { expect(parseSuppressions(stringifySuppressions([entry]))).toEqual([entry]); });
  it("accepts an empty file", () => { expect(parseSuppressions("")).toEqual([]); });
  it.each([
    ["a missing reason", { ...entry, reason: "" }, "reason"],
    ["a missing expiry", { ...entry, expires: undefined }, "expires"],
    ["a missing approver", { ...entry, approver: undefined }, "approver"],
    ["an unknown field", { ...entry, owner: "x" }, "unknown field 'owner'"],
    ["an expiry past the horizon", { ...entry, expires: "2027-03-02" }, "longest allowed is 90"],
    ["an expiry before creation", { ...entry, expires: "2026-11-01" }, "after 'created'"],
    ["an absolute path", { ...entry, path: "/etc/passwd" }, "relative"],
    ["a path that climbs out", { ...entry, path: "../x.ts" }, "relative"],
    ["a non-date expiry", { ...entry, expires: "soon" }, "expires"],
  ])("refuses %s", (_name, bad, message) => {
    expect(() => parseSuppressions(stringifySuppressions([JSON.parse(JSON.stringify(bad))]))).toThrow(message);
  });
  it("refuses an unknown top-level field and a wrong version", () => {
    expect(() => parseSuppressions("version: 1\nextra: 1\n")).toThrow("unknown top-level");
    expect(() => parseSuppressions("version: 2\nsuppressions: []\n")).toThrow("version");
  });
});

describe("matching", () => {
  it("covers the same file, within five lines, same kind of flaw", () => {
    expect(findSuppression(finding(), [entry], NOW)).toBe(entry);
    expect(findSuppression(finding({ reviewAnnotation: { path: "src/users.ts", startLine: 17 } }), [entry], NOW)).toBe(entry);
  });
  it("does not cover another file, a distant line or another flaw", () => {
    expect(findSuppression(finding({ reviewAnnotation: { path: "src/other.ts", startLine: 12 } }), [entry], NOW)).toBeUndefined();
    expect(findSuppression(finding({ reviewAnnotation: { path: "src/users.ts", startLine: 18 } }), [entry], NOW)).toBeUndefined();
    expect(findSuppression(finding({ category: "xss", title: "XSS" }), [entry], NOW)).toBeUndefined();
  });
  it("needs the whole path, not a suffix", () => {
    expect(findSuppression(finding({ reviewAnnotation: { path: "packages/a/src/users.ts", startLine: 12 } }), [entry], NOW)).toBeUndefined();
    expect(findSuppression(finding({ reviewAnnotation: { path: "./src/users.ts", startLine: 12 } }), [entry], NOW)).toBe(entry);
  });
  it("does not cover before the created day", () => {
    expect(findSuppression(finding(), [entry], Date.parse("2026-11-30T00:00:00Z"))).toBeUndefined();
  });
  it("stops covering after the expiry day", () => {
    expect(suppressionActive(entry, Date.parse("2027-02-01T23:59:00Z"))).toBe(true);
    expect(findSuppression(finding(), [entry], Date.parse("2027-02-02T00:00:00Z"))).toBeUndefined();
  });
});

describe("horizon", () => {
  it("accepts exactly 90 days", () => {
    expect(parseSuppressions(stringifySuppressions([{ ...entry, created: "2026-12-01", expires: "2027-03-01" }]))).toHaveLength(1);
  });
});
