import { describe, expect, it } from "vitest";
import { sameFlaw, titleSimilarity, type SimilarityInput } from "./finding-similarity.js";

const at = (title: string, category: string, path: string, start: number, end?: number, extra: Partial<SimilarityInput> = {}): SimilarityInput => ({ title, category, location: { path, startLine: start, ...(end ? { endLine: end } : {}) }, ...extra });

const P = "src/handlers/account.ts";
describe("sameFlaw is conservative", () => {
  // Pairs that are DISTINCT vulnerabilities: merging any of them would hide a real finding.
  const distinct: Array<[string, SimilarityInput, SimilarityInput]> = [
    ["SQL injection and XSS on one line", at("Unsanitized search input reaches SQL query", "sql-injection", P, 10, 10), at("Unsanitized search input rendered as HTML in search handler", "xss", P, 10, 10)],
    ["two different auth flaws on one handler", at("Missing role check on delete user", "broken-access-control", P, 10, 30), at("IDOR on invoice id parameter", "broken-access-control", P, 15, 16)],
    ["IDOR and mass assignment", at("IDOR on profile id lets any user read another profile", "broken-access-control", P, 20, 25), at("Mass assignment lets a caller set the admin role", "mass-assignment", P, 20, 25)],
    ["command injection through two parameters of one call", at("Command injection via filename", "command-injection", P, 40, 40), at("Command injection via branch argument", "command-injection", P, 40, 40)],
    ["same category, lines 3 apart, different handlers", at("SQL injection in login", "sql-injection", P, 10, 10), at("SQL injection in export report", "sql-injection", P, 12, 12)],
    ["same category, adjacent but not overlapping lines, identical title", at("SQL injection in user lookup", "sql-injection", P, 10, 10), at("SQL injection in user lookup", "sql-injection", P, 12, 12)],
    ["different category and different CWE on the same range, shared words", at("Challenge 7 accepts a fixed predictable admin reset token", "insecure-randomness", P, 36, 36, { cwe: ["CWE-330"] }), at("Hard-coded admin reset token grants reset-success response", "hardcoded-secret", P, 36, 36, { cwe: ["CWE-798"] })],
    ["hardcoded secret and missing rate limit on a login handler", at("Admin login handler password is hardcoded", "hardcoded-secret", P, 5, 9, { cwe: ["CWE-798"] }), at("Admin login handler password attempts are not rate limited", "missing-rate-limit", P, 5, 9, { cwe: ["CWE-307"] })],
    ["same category, different CWE", at("Weak hash for passwords in login handler", "crypto-misuse", P, 41, 41, { cwe: ["CWE-916"] }), at("Weak hash for passwords in login handler", "crypto-misuse", P, 41, 41, { cwe: ["CWE-327"] })],
    ["shared CWE across different categories", at("Weird flaw", "sql-injection", P, 5, 6, { cwe: ["CWE-798"] }), at("Another word", "xss", P, 5, 6, { cwe: ["CWE-798"] })],
    ["same category, overlapping lines, unrelated titles", at("Password hashes use unsalted MD5", "crypto-misuse", P, 41, 41), at("Session token is predictable", "crypto-misuse", P, 41, 42)],
    ["stored versus reflected XSS in one template", at("Stored XSS in the users page", "xss", "views/users.ejs", 40, 40), at("Reflected XSS in search", "xss", "views/users.ejs", 40, 41)],
    ["same title in two files", at("SQL injection in user lookup", "sql-injection", "a.py", 10, 12), at("SQL injection in user lookup", "sql-injection", "b.py", 10, 12)],
    ["an exact title but a wide range of a whole file with another flaw", at("Stored XSS in profile page", "xss", "app.js", 1, 400), at("Reflected XSS in search box", "xss", "app.js", 120, 121)],
  ];
  it.each(distinct)("keeps apart: %s", (_name, a, b) => {
    expect(sameFlaw(a, b)).toBe(false);
    expect(sameFlaw(b, a)).toBe(false);
  });

  // Pairs that are one flaw reported twice (by two batches): they may merge.
  const duplicates: Array<[string, SimilarityInput, SimilarityInput]> = [
    ["the same title twice", at("SQL injection in user lookup", "sql-injection", P, 10, 12), at("SQL injection in user lookup", "sql-injection", P, 11, 12)],
    ["a reworded title with a shared CWE", at("SQL injection in user lookup via id parameter", "sql-injection", P, 10, 12, { cwe: ["CWE-89"] }), at("SQL injection in user lookup through the id parameter", "sql-injection", P, 10, 13, { cwe: ["CWE-89"] })],
    ["stored XSS in the request viewer", at("Stored XSS in WebWolf request trace viewer", "xss", "requests.html", 47, 47, { cwe: ["CWE-79"] }), at("Stored XSS in the WebWolf request trace viewer", "xss", "requests.html", 47, 47, { cwe: ["CWE-79"] })],
    ["a missing CWE needs a very close title", at("Hard-coded JWT signing key allows token forgery", "hardcoded-secret", "config.py", 13, 13), at("Hard-coded JWT signing key allows forgery of tokens", "hardcoded-secret", "config.py", 13, 13)],
    ["the memory endpoint reported twice", at("Unauthenticated memory endpoint exposes all uploaded memories", "broken-access-control", "routes/memory.ts", 22, 25, { cwe: ["CWE-862"] }), at("Unauthenticated memory endpoint exposes all the uploaded memories", "broken-access-control", "routes/memory.ts", 22, 25, { cwe: ["CWE-862"] })],
  ];
  it.each(duplicates)("merges: %s", (_name, a, b) => {
    expect(sameFlaw(a, b)).toBe(true);
    expect(sameFlaw(b, a)).toBe(true);
  });

  it("does not merge findings with no location", () => {
    expect(sameFlaw({ title: "a", category: "xss" }, { title: "a", category: "xss" })).toBe(false);
  });
});

describe("titleSimilarity", () => {
  it("is high for the same words in another order and zero for unrelated titles", () => {
    expect(titleSimilarity("Authenticated user can change another user's password", "Authenticated users can change another account's password")).toBeGreaterThan(0.4);
    expect(titleSimilarity("Open redirect in learn route", "Catastrophic backtracking in routing regex")).toBe(0);
    expect(titleSimilarity("", "x")).toBe(0);
  });
});
