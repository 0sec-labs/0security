import { describe, expect, it } from "vitest";
import observed from "./__fixtures__/observed-duplicates.json" with { type: "json" };
import sameSite from "./__fixtures__/observed-same-site.json" with { type: "json" };
import { codeTokens, namedSubjects, sameFlaw, titleSimilarity, type SimilarityInput } from "./finding-similarity.js";

interface Observed { title: string; category: string; description: string; evidence: { request: string; response: string; analysis: string }; reviewAnnotation: { path: string; startLine: number; endLine: number } }
const fromScan = (finding: Observed): SimilarityInput => ({ title: finding.title, category: finding.category, description: finding.description, evidenceAnalysis: finding.evidence.analysis, evidenceText: `${finding.evidence.request}\n${finding.evidence.response}`, location: finding.reviewAnnotation });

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

  // Trimmed copies of the pairs a WebGoat and a Juice Shop scan reported twice, which the title rule alone missed.
  it.each([
    ["a hardcoded JWT key filed once as a secret and once as weak randomness", observed.jwt],
    ["CSRF disabled for the whole filter chain, reported for two different routes", observed.csrf],
    ["a ZIP extraction path check, cited on lines 33-34 and 31-35", observed.zip],
  ])("merges the observed pair: %s", (_name, [a, b]) => {
    expect(sameFlaw(fromScan(a as Observed), fromScan(b as Observed))).toBe(true);
    expect(sameFlaw(fromScan(b as Observed), fromScan(a as Observed))).toBe(true);
  });

  const F = "src/main/java/app/JWTSecretKeyEndpoint.java";
  const jwt = (extra: Partial<SimilarityInput>): SimilarityInput => ({ title: "JWT secret is selected from a five-word candidate pool", category: "hardcoded-secret", location: { path: F, startLine: 34, endLine: 38 }, description: "The key comes from SECRETS through new Random().nextInt(SECRETS.length) and signs the token.", ...extra });
  // Constructed near the observed pairs: the same place, a shared word or a shared category, but another flaw.
  const apart: Array<[string, SimilarityInput, SimilarityInput]> = [
    ["the same JWT lines, but a missing expiry is another flaw", jwt({}), jwt({ title: "JWT secret token never expires", category: "broken-authentication", description: "The token carries no exp claim, so a stolen token works forever." })],
    ["a hardcoded secret and weak randomness that quote no common code", jwt({ description: "A fixed list of words is the signing key." }), jwt({ title: "JWT secret choice is predictable", category: "insecure-randomness", description: "The pick uses a pseudo random generator." })],
    ["CSRF on one line, but the next line is another route", { title: "CSRF is disabled for registration", category: "csrf", cwe: ["CWE-352"], location: { path: "Web.java", startLine: 71, endLine: 71 } }, { title: "CSRF is disabled for registration", category: "csrf", cwe: ["CWE-352"], location: { path: "Web.java", startLine: 72, endLine: 72 } }],
    ["CSRF on one line that names two different routes", { title: "CSRF in password change via oldPassword field", category: "csrf", cwe: ["CWE-352"], location: { path: "Web.java", startLine: 71, endLine: 71 } }, { title: "CSRF in account deletion", category: "csrf", cwe: ["CWE-352"], location: { path: "Web.java", startLine: 71, endLine: 71 } }],
    ["ZIP extraction traversal and an upload filename traversal in one file", { title: "ZIP extraction path check permits overwriting files", category: "path-traversal", cwe: ["CWE-22"], location: { path: "routes/fileUpload.ts", startLine: 31, endLine: 35 }, description: "extractZipBuffer tests absolutePath.includes(path.resolve('.')) before the write." }, { title: "Upload filename permits writes outside the folder", category: "path-traversal", cwe: ["CWE-22"], location: { path: "routes/fileUpload.ts", startLine: 33, endLine: 40 }, description: "The multer callback uses file.originalname as the target and path.resolve('.') as the base." }],
    ["ZIP extraction traversal and a ZIP bomb on the same lines", { title: "ZIP upload path check permits writes outside the complaints directory", category: "path-traversal", location: { path: "routes/fileUpload.ts", startLine: 31, endLine: 35 }, description: "absolutePath.includes(path.resolve('.')) and createWriteStream write the entry." }, { title: "ZIP upload has no limit on expanded size", category: "denial-of-service", location: { path: "routes/fileUpload.ts", startLine: 31, endLine: 35 }, description: "absolutePath.includes(path.resolve('.')) and createWriteStream write every entry unbounded." }],
  ];
  it.each(apart)("keeps apart, near the observed pairs: %s", (_name, a, b) => {
    expect(sameFlaw(a, b)).toBe(false);
    expect(sameFlaw(b, a)).toBe(false);
  });

  it("reads quoted code, not file names or prose", () => {
    expect([...codeTokens("See JWTSecretKeyEndpoint.java and `path.resolve('.')`, then nextInt(SECRETS.length) with JWT_SECRET at host example.com")].sort()).toEqual(["jwt_secret", "nextint", "path.resolve", "secrets.length"]);
  });

  it("does not merge findings with no location", () => {
    expect(sameFlaw({ title: "a", category: "xss" }, { title: "a", category: "xss" })).toBe(false);
  });
});

// Rows of the third rehearsal (WebGoat), trimmed: one site reported with different words, and pairs that only look alike.
describe("the same site, reworded", () => {
  const rows = <K extends keyof typeof sameSite>(key: K): SimilarityInput[] => (sameSite[key] as unknown as Observed[]).map(fromScan);
  const all = (items: SimilarityInput[], expected: boolean) => { for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) { expect(sameFlaw(items[i]!, items[j]!)).toBe(expected); expect(sameFlaw(items[j]!, items[i]!)).toBe(expected); } };
  it("merges the three Northstar redirect findings and the account verification pair filed under two access categories", () => {
    all(rows("northstar"), true);
    all(rows("access"), true);
  });
  it("merges the two hardcoded reset-token findings but not the weak-randomness one", () => {
    const [hardcoded, fixed, random] = rows("resetToken") as [SimilarityInput, SimilarityInput, SimilarityInput];
    expect(sameFlaw(hardcoded, fixed)).toBe(true);
    expect(sameFlaw(hardcoded, random)).toBe(false);
    expect(sameFlaw(fixed, random)).toBe(false);
  });
  it("must not merge: registration CSRF and a CSRF on another route on the same line", () => { all(rows("csrfRoutes"), false); });
  it("must not merge: a key-space finding and a randomness finding with different CWEs and one shared identifier", () => { all(rows("jwtKeyspace"), false); });
  const at2 = (title: string, category: string, extra: Partial<SimilarityInput> = {}): SimilarityInput => at(title, category, "src/Upload.java", 51, 53, { cwe: ["CWE-22"], ...extra });
  it("must not merge: titles that name different routes or products", () => {
    expect(sameFlaw(at2("Multipart upload filename path traversal in WebGoat profile upload", "path-traversal"), at2("Multipart upload filename path traversal in WebWolf file server", "path-traversal"))).toBe(false);
    expect(sameFlaw(at2("Open redirect at /northstar/go", "open-redirect"), at2("Open redirect at /partner/out", "open-redirect"))).toBe(false);
    // One title names a route the other finding never mentions: another endpoint.
    expect(sameFlaw(at2("POST /cia/quiz is callable cross-site without a token", "csrf", { cwe: ["CWE-352"] }), at2("Public registration can force a victim into an account", "csrf", { cwe: ["CWE-352"], description: "The registration form posts to the signup action." }))).toBe(false);
    // A shared route does not excuse a different product, and a shared product does not excuse a different route.
    expect(sameFlaw(at2("Path traversal at /files in WebGoat", "path-traversal"), at2("Path traversal at /files in WebWolf", "path-traversal"))).toBe(false);
    expect(sameFlaw(at2("Path traversal at /files/upload in WebWolf", "path-traversal"), at2("Path traversal at /files/download in WebWolf", "path-traversal"))).toBe(false);
    // A name the other finding does cite is the same subject.
    expect(sameFlaw(at2("Multipart filename path traversal permits file overwrite", "path-traversal", { description: "The WebWolf file server stores the upload." }), at2("WebWolf upload path traversal permits file overwrite", "path-traversal"))).toBe(true);
  });
  it("reads routes and CamelCase names as the subjects of a title", () => {
    expect([...namedSubjects("POST /cia/quiz is callable; GoatBank and WebWolf, not ../ or XSS")].sort()).toEqual(["/cia/quiz", "goatbank", "webwolf"]);
  });
});

describe("titleSimilarity", () => {
  it("is high for the same words in another order and zero for unrelated titles", () => {
    expect(titleSimilarity("Authenticated user can change another user's password", "Authenticated users can change another account's password")).toBeGreaterThan(0.4);
    expect(titleSimilarity("Open redirect in learn route", "Catastrophic backtracking in routing regex")).toBe(0);
    expect(titleSimilarity("", "x")).toBe(0);
  });
});
