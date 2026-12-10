import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractCitedCodeSymbols,
  isSemanticRootCauseDuplicate,
  verifyFindingLocationAnchors,
} from "./finding-location-verifier.js";

const dirs: string[] = [];
function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "0-loc-verifier-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("extractCitedCodeSymbols", () => {
  it("extracts backticked identifiers, Type::method, fn foo, def bar", () => {
    const symbols = extractCitedCodeSymbols(
      "Calls `sanitize_input` inside AuthService::verify_jwt, also see fn handle_upload and def parse_payload in `src/auth/jwt.ts` (`true`, `error`).",
    );
    expect(symbols).toContain("sanitize_input");
    expect(symbols).toContain("AuthService::verify_jwt");
    expect(symbols).toContain("handle_upload");
    expect(symbols).toContain("parse_payload");
    expect(symbols).not.toContain("src/auth/jwt.ts");
    expect(symbols).not.toContain("true");
    expect(symbols).not.toContain("error");
  });

  it("excludes bare file paths, URLs, and generic keywords", () => {
    const symbols = extractCitedCodeSymbols(
      "See `app/routes/users.ts`, `./config.json`, https://example.com/api?foo_bar=1, `const`, `return`, `false`, and `request`.",
    );
    expect(symbols).toEqual([]);
  });

  it("extracts callee names from backticked function calls", () => {
    const symbols = extractCitedCodeSymbols("Unsanitized input reaches `exec_shell(cmd)` via `obj.renderTemplate()`.");
    expect(symbols).toContain("exec_shell");
    expect(symbols).toContain("renderTemplate");
  });
});

describe("verifyFindingLocationAnchors", () => {
  it("returns grounded when cited symbol appears within +/- 15 lines of cited range", () => {
    const root = makeWorkspace();
    const lines = Array.from({ length: 60 }, (_, i) => `// line ${i + 1}`);
    lines[34] = "pub fn handle_upload(req: Request) {";
    writeFileSync(join(root, "upload.rs"), lines.join("\n") + "\n");

    const result = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "upload.rs",
      sourceStartLine: 25,
      sourceEndLine: 28,
      title: "Path traversal in `handle_upload`",
      description: "fn handle_upload writes without canonicalizing",
    });

    expect(result.grounded).toBe(true);
    expect(result.actualMatches).toEqual([]);
  });

  it("returns grounded: false with actualMatches when cited symbols live elsewhere in the file", () => {
    const root = makeWorkspace();
    const lines = Array.from({ length: 100 }, (_, i) => `// padding ${i + 1}`);
    lines[84] = "def verify_webhook_sig(payload, sig):";
    lines[85] = "    return hmac_compare(payload, sig)";
    writeFileSync(join(root, "webhook.py"), lines.join("\n") + "\n");

    const result = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "webhook.py",
      sourceStartLine: 10,
      sourceEndLine: 12,
      title: "Timing side-channel in `verify_webhook_sig`",
      description: "def verify_webhook_sig uses non-constant comparison `hmac_compare`",
    });

    expect(result.grounded).toBe(false);
    expect(result.citedSymbols).toEqual(expect.arrayContaining(["verify_webhook_sig", "hmac_compare"]));
    expect(result.actualMatches).toEqual([
      { symbol: "verify_webhook_sig", line: 85 },
      { symbol: "hmac_compare", line: 86 },
    ]);
    expect(result.warning).toContain("webhook.py");
    expect(result.warning).toContain("85");
  });

  it("rejects path traversal and symlink escapes without throwing", () => {
    const parent = makeWorkspace();
    const root = join(parent, "repo");
    mkdirSync(root);
    writeFileSync(join(parent, "secret.ts"), "export function leakSecret() {}\n");
    symlinkSync(join(parent, "secret.ts"), join(root, "escape.ts"));

    const traversal = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "../secret.ts",
      sourceStartLine: 1,
      title: "Issue in `leakSecret`",
    });
    expect(traversal.grounded).toBe(false);
    expect(traversal.actualMatches).toEqual([]);
    expect(traversal.warning).toBeTruthy();

    const symlinkEscape = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "escape.ts",
      sourceStartLine: 1,
      title: "Issue in `leakSecret`",
    });
    expect(symlinkEscape.grounded).toBe(false);
    expect(symlinkEscape.actualMatches).toEqual([]);
  });

  it("never throws on missing or unreadable files", () => {
    const root = makeWorkspace();
    const missing = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "does/not/exist.ts",
      sourceStartLine: 1,
      title: "Issue in `missingFn`",
    });
    expect(missing.grounded).toBe(true);
    expect(missing.actualMatches).toEqual([]);
  });

  it("treats cited symbols matching the enclosing function declaration (>15 lines above) as grounded", () => {
    const root = makeWorkspace();
    const tsLines = [
      ...Array.from({ length: 9 }, (_, i) => `// header ${i + 1}`),
      "export async function handleUserSearch(req: Request, res: Response) {",
      ...Array.from({ length: 31 }, (_, i) => `  const v${i} = ${i};`),
      "  const rows = await db.query(\"SELECT * FROM users WHERE q = \" + req.query.q);",
      "  return res.json(rows);",
      "}",
    ];
    writeFileSync(join(root, "search.ts"), tsLines.join("\n") + "\n");

    const tsRes = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "search.ts",
      sourceStartLine: 42,
      sourceEndLine: 43,
      title: "SQL injection in handleUserSearch",
      description: "Interpolates req.query.q directly into SQL",
    });
    expect(tsRes.grounded).toBe(true);
    expect(tsRes.actualMatches).toEqual([]);

    const pyLines = [
      "def handle_export_report(req):",
      ...Array.from({ length: 30 }, (_, i) => `    x_${i} = ${i}`),
      "    return db.execute(req.args.get('q'))",
    ];
    writeFileSync(join(root, "report.py"), pyLines.join("\n") + "\n");

    const pyRes = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "report.py",
      sourceStartLine: 32,
      sourceEndLine: 32,
      title: "SQL injection in handle_export_report",
    });
    expect(pyRes.grounded).toBe(true);
    expect(pyRes.actualMatches).toEqual([]);
  });

  it("does NOT ground against a previous closed function above the cited range", () => {
    const root = makeWorkspace();
    const lines = [
      "export function firstHandler(req: Request) {",
      ...Array.from({ length: 10 }, (_, i) => `  const a${i} = ${i};`),
      "}",
      "",
      "export function secondHandler(req: Request) {",
      ...Array.from({ length: 30 }, (_, i) => `  const b${i} = ${i};`),
      "  return db.query(req.query.q);",
      "}",
    ];
    writeFileSync(join(root, "handlers.ts"), lines.join("\n") + "\n");

    const res = verifyFindingLocationAnchors({
      workspaceRoot: root,
      sourcePath: "handlers.ts",
      sourceStartLine: 45,
      sourceEndLine: 45,
      title: "SQL injection in firstHandler",
    });
    expect(res.grounded).toBe(false);
    expect(res.actualMatches).toEqual([{ symbol: "firstHandler", line: 1 }]);
  });
});

describe("isSemanticRootCauseDuplicate", () => {
  it("merges same-file findings within <= 12 lines when title token Jaccard >= 0.45", () => {
    const a = {
      id: "a",
      category: "command-injection",
      title: "Command injection in archive extractor via tar filename",
      reviewAnnotation: { path: "src/archive.ts", startLine: 40, endLine: 44 },
    };
    const b = {
      id: "b",
      category: "command-injection",
      title: "OS command injection when archive extractor processes filename",
      reviewAnnotation: { path: "src/archive.ts", startLine: 52, endLine: 55 },
    };
    expect(isSemanticRootCauseDuplicate(a, b)).toBe(true);
  });

  it("merges same-file findings with >= 2 shared concrete symbols and title Jaccard >= 0.40", () => {
    const a = {
      id: "a",
      category: "path-traversal",
      title: "Path traversal in archive handler",
      description: "Calls `resolveArchiveEntry` without `checkSymlinkRoot`",
      reviewAnnotation: { path: "src/archive.ts", startLine: 20 },
    };
    const b = {
      id: "b",
      category: "path-traversal",
      title: "Path traversal via symlink in archive handler",
      description: "`resolveArchiveEntry` trusts `checkSymlinkRoot` bypass",
      reviewAnnotation: { path: "src/archive.ts", startLine: 140 },
    };
    expect(isSemanticRootCauseDuplicate(a, b)).toBe(true);
  });

  it("does NOT merge cross-file findings even with locationMismatch, shared symbols and similar titles", () => {
    const grounded = {
      id: "a",
      category: "ssrf",
      title: "SSRF redirect bypass in `fetchUpstreamMetadata`",
      description: "`fetchUpstreamMetadata` follows redirects without host check",
      reviewAnnotation: { path: "src/proxy/fetch.ts", startLine: 88 },
    };
    const mislocated = {
      id: "b",
      category: "ssrf",
      title: "SSRF in `fetchUpstreamMetadata`",
      description: "`fetchUpstreamMetadata` allows internal IP fetch",
      reviewAnnotation: { path: "src/proxy/router.ts", startLine: 12, locationMismatch: true },
    };
    expect(isSemanticRootCauseDuplicate(grounded, mislocated)).toBe(false);

    // Same for >= 2 shared concrete symbols
    const twoSymExisting = {
      id: "c",
      category: "ssrf",
      title: "Server-side request forgery via `fetchUpstreamMetadata`",
      description: "Calls `followRedirectChain` inside `fetchUpstreamMetadata`",
      reviewAnnotation: { path: "src/proxy/fetch.ts", startLine: 88 },
    };
    const twoSymIncoming = {
      id: "d",
      category: "ssrf",
      title: "SSRF request via `fetchUpstreamMetadata`",
      description: "`fetchUpstreamMetadata` trusts `followRedirectChain`",
      reviewAnnotation: { path: "src/proxy/router.ts", startLine: 12, locationMismatch: true },
    };
    expect(isSemanticRootCauseDuplicate(twoSymExisting, twoSymIncoming)).toBe(false);
  });

  it("does NOT merge similar findings in different files that cite the same symbols", () => {
    const grounded = {
      id: "a",
      category: "broken-access-control",
      title: "Missing tenant authorization check in billing export",
      description: "`exportTenantInvoices` trusts `parseBillingHeader`",
      reviewAnnotation: { path: "src/billing/export.ts", startLine: 45 },
    };
    const crossFile = {
      id: "b",
      category: "broken-access-control",
      title: "Missing tenant authorization check on billing export route",
      description: "Calls `exportTenantInvoices` with `parseBillingHeader`",
      reviewAnnotation: { path: "src/routes/billing.ts", startLine: 19 },
    };
    expect(isSemanticRootCauseDuplicate(grounded, crossFile)).toBe(false);
    // The identical pair in the SAME file is merged.
    const sameFile = { ...crossFile, reviewAnnotation: { path: "src/billing/export.ts", startLine: 400 } };
    expect(isSemanticRootCauseDuplicate(grounded, sameFile)).toBe(true);
  });

  it("does NOT merge distinct bugs in the same file (different functions and line windows)", () => {
    const bug1 = {
      id: "a",
      category: "sql-injection",
      title: "SQL injection in `searchInvoices` query builder",
      description: "`searchInvoices` interpolates filter parameter",
      reviewAnnotation: { path: "src/db/queries.ts", startLine: 15, endLine: 22 },
    };
    const bug2 = {
      id: "b",
      category: "sql-injection",
      title: "Blind SQL injection in `deleteCustomerRecord` audit query",
      description: "`deleteCustomerRecord` concatenates customer_id",
      reviewAnnotation: { path: "src/db/queries.ts", startLine: 185, endLine: 192 },
    };
    expect(isSemanticRootCauseDuplicate(bug1, bug2)).toBe(false);
  });

  it("does NOT merge unrelated mis-located findings with different symbols and titles", () => {
    const grounded = {
      id: "a",
      category: "xss",
      title: "Stored XSS in `renderMarkdownBio`",
      reviewAnnotation: { path: "src/views/profile.ts", startLine: 30 },
    };
    const unrelated = {
      id: "b",
      category: "sql-injection",
      title: "SQL injection in `queryOrderHistory`",
      reviewAnnotation: { path: "src/db/orders.ts", startLine: 5, locationMismatch: true },
    };
    expect(isSemanticRootCauseDuplicate(grounded, unrelated)).toBe(false);
  });

  it("enforces matching categories inside isSemanticRootCauseDuplicate directly", () => {
    const a = {
      id: "a",
      category: "sql-injection",
      title: "Injection in `searchInvoices` query",
      description: "Uses `searchInvoices` and `buildFilter`",
      reviewAnnotation: { path: "src/db/queries.ts", startLine: 15, endLine: 20 },
    };
    const b = {
      id: "b",
      category: "xss",
      title: "Injection in `searchInvoices` query",
      description: "Uses `searchInvoices` and `buildFilter`",
      reviewAnnotation: { path: "src/db/queries.ts", startLine: 16, endLine: 20 },
    };
    const missingCat = {
      id: "c",
      title: "Injection in `searchInvoices` query",
      description: "Uses `searchInvoices` and `buildFilter`",
      reviewAnnotation: { path: "src/db/queries.ts", startLine: 16, endLine: 20 },
    };
    expect(isSemanticRootCauseDuplicate(a, b)).toBe(false);
    expect(isSemanticRootCauseDuplicate(a, missingCat)).toBe(false);
  });

  it("does NOT merge distinct endpoints or handlers in the same controller file", () => {
    const profileEndpoint = {
      id: "a",
      category: "idor",
      title: "IDOR in GET /api/users/:id/profile endpoint",
      description: "Missing ownership check on profile endpoint",
      reviewAnnotation: { path: "src/controllers/users.ts", startLine: 30, endLine: 35 },
    };
    const ordersEndpoint = {
      id: "b",
      category: "idor",
      title: "IDOR in GET /api/users/:id/orders endpoint",
      description: "Missing ownership check on orders endpoint",
      reviewAnnotation: { path: "src/controllers/users.ts", startLine: 240, endLine: 245 },
    };
    expect(isSemanticRootCauseDuplicate(profileEndpoint, ordersEndpoint)).toBe(false);

    const deleteHandler = {
      id: "c",
      category: "broken-access-control",
      title: "Missing authorization check in deleteProject handler",
      description: "Fails to call `requireTenantRole` before deletion",
      reviewAnnotation: { path: "src/controllers/projects.ts", startLine: 30, endLine: 40 },
    };
    const exportHandler = {
      id: "d",
      category: "broken-access-control",
      title: "Missing authorization check in exportProject handler",
      description: "Fails to call `requireTenantRole` before export",
      reviewAnnotation: { path: "src/controllers/projects.ts", startLine: 240, endLine: 250 },
    };
    expect(isSemanticRootCauseDuplicate(deleteHandler, exportHandler)).toBe(false);
  });

  it("does NOT let a cross-file locationMismatch swallow unrelated findings sharing one common symbol or title tokens only", () => {
    const mismatchFinding = {
      id: "a",
      category: "command-injection",
      title: "Archive import shell injection",
      description: "Calls `execSync` with untrusted filename",
      reviewAnnotation: { path: "src/import.ts", startLine: 10, locationMismatch: true },
    };
    const unrelatedExec = {
      id: "b",
      category: "command-injection",
      title: "DNS diagnostic tool arbitrary execution",
      description: "Passes host argument to `execSync`",
      reviewAnnotation: { path: "src/diag.ts", startLine: 40 },
    };
    expect(isSemanticRootCauseDuplicate(mismatchFinding, unrelatedExec)).toBe(false);

    const similarTitleNoSymbolsA = {
      id: "c",
      category: "broken-access-control",
      title: "Missing authorization check on admin billing endpoint",
      reviewAnnotation: { path: "src/billing.ts", startLine: 12, locationMismatch: true },
    };
    const similarTitleNoSymbolsB = {
      id: "d",
      category: "broken-access-control",
      title: "Missing authorization check on admin audit endpoint",
      reviewAnnotation: { path: "src/audit.ts", startLine: 90 },
    };
    expect(isSemanticRootCauseDuplicate(similarTitleNoSymbolsA, similarTitleNoSymbolsB)).toBe(false);
  });
});

describe("ToolExecutor integration with location verification and semantic dedup", () => {
  it("marks mis-located findings needs_verify with actionable warning and merges mis-located duplicates", async () => {
    const { ToolExecutor } = await import("./tools.js");
    const root = makeWorkspace();
    const lines = Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`);
    lines[64] = "export function executeUnsafeCmd(arg: string) { return execSync(arg); }";
    writeFileSync(join(root, "exec.ts"), lines.join("\n") + "\n");
    writeFileSync(join(root, "other.ts"), "export function unrelatedHelper() { return 1; }\n");

    const ctx = {
      target: "https://target.test",
      scanId: "loc-verify-integration",
      scopePath: root,
      dedupeScope: "scan" as const,
      findings: [] as any[],
      attackResults: [],
      targetInfo: {},
    };
    const executor = new ToolExecutor(ctx, null);

    // 1. Mis-located finding: cites executeUnsafeCmd at line 5, but it actually lives at line 65
    const mislocatedRes = await executor.execute({
      name: "finding",
      arguments: {
        title: "Command injection in `executeUnsafeCmd`",
        severity: "critical",
        category: "command-injection",
        description: "`executeUnsafeCmd` passes untrusted input to shell",
        evidence_request: "exec.ts:5",
        evidence_response: "execSync(arg)",
        source_path: "exec.ts",
        source_start_line: 5,
      },
    });
    expect(mislocatedRes.success).toBe(true);
    expect(ctx.findings).toHaveLength(1);
    expect(ctx.findings[0].publishability).toBe("needs_verify");
    expect(ctx.findings[0].reviewAnnotation?.locationMismatch).toBe(true);
    expect(ctx.findings[0].triageNote).toContain("executeUnsafeCmd:65");

    // 2. A similar finding in a DIFFERENT file is not merged
    const otherFile = await executor.execute({
      name: "finding",
      arguments: {
        title: "OS command execution in `executeUnsafeCmd`",
        severity: "critical",
        category: "command-injection",
        description: "Untrusted input flows into `executeUnsafeCmd`",
        evidence_request: "other.ts:1",
        evidence_response: "execSync(arg)",
        source_path: "other.ts",
        source_start_line: 1,
      },
    });
    expect(otherFile.success).toBe(true);
    expect((otherFile.output as any).message ?? "").not.toContain("merged with existing finding");
    expect(ctx.findings).toHaveLength(2);

    // 3. A duplicate in the SAME file citing the same symbol merges into the first finding
    const dupeRes = await executor.execute({
      name: "finding",
      arguments: {
        title: "Command injection in `executeUnsafeCmd` shell call",
        severity: "critical",
        category: "command-injection",
        description: "Untrusted input flows into `executeUnsafeCmd`",
        evidence_request: "exec.ts:7",
        evidence_response: "execSync(arg)",
        source_path: "exec.ts",
        source_start_line: 7,
      },
    });
    expect(dupeRes.success).toBe(true);
    expect((dupeRes.output as any).message).toContain("merged with existing finding");
    expect(ctx.findings).toHaveLength(2);
  });

  it("sets locationMismatch on cross-file mis-located findings citing a symbol from another saved finding", async () => {
    const { ToolExecutor } = await import("./tools.js");
    const root = makeWorkspace();
    writeFileSync(
      join(root, "fetch.ts"),
      "export async function fetchUpstreamMetadata(url: string) {\n  return fetch(url);\n}\n",
    );
    writeFileSync(
      join(root, "router.ts"),
      "export function registerRoutes(app: any) {\n  return app;\n}\n",
    );
    writeFileSync(join(root, "worker.ts"), "export function runWorker() {\n  return 1;\n}\n");

    const ctx = {
      target: "https://target.test",
      scanId: "cross-file-mismatch",
      scopePath: root,
      dedupeScope: "scan" as const,
      findings: [] as any[],
      attackResults: [],
      targetInfo: {},
    };
    const executor = new ToolExecutor(ctx, null);

    // 1. Grounded finding in fetch.ts
    const grounded = await executor.execute({
      name: "finding",
      arguments: {
        title: "SSRF redirect bypass in `fetchUpstreamMetadata`",
        severity: "high",
        category: "ssrf",
        description: "`fetchUpstreamMetadata` fetches arbitrary URLs",
        evidence_request: "fetch.ts:2",
        evidence_response: "fetch(url)",
        source_path: "fetch.ts",
        source_start_line: 2,
      },
    });
    expect(grounded.success).toBe(true);
    expect(ctx.findings).toHaveLength(1);
    expect(ctx.findings[0].reviewAnnotation?.locationMismatch).toBeUndefined();

    // 2. Mis-located duplicate pointing at router.ts (actualMatches = [] in router.ts, symbol matches fetch.ts finding)
    const dupe = await executor.execute({
      name: "finding",
      arguments: {
        title: "SSRF in `fetchUpstreamMetadata`",
        severity: "high",
        category: "ssrf",
        description: "`fetchUpstreamMetadata` allows internal network access",
        evidence_request: "router.ts:1",
        evidence_response: "fetch(url)",
        source_path: "router.ts",
        source_start_line: 1,
      },
    });
    expect(dupe.success).toBe(true);
    expect((dupe.output as any).message ?? "").not.toContain("merged with existing finding");
    expect(ctx.findings).toHaveLength(2);
    expect(ctx.findings[1].publishability).toBe("needs_verify");
    expect(ctx.findings[1].reviewAnnotation?.locationMismatch).toBe(true);

    // 3. Non-duplicate cross-file mis-located finding citing fetchUpstreamMetadata still gets needs_verify + locationMismatch
    const distinctMislocated = await executor.execute({
      name: "finding",
      arguments: {
        title: "DNS rebinding TOCTOU inside `fetchUpstreamMetadata` proxy worker",
        severity: "medium",
        category: "ssrf",
        description: "Re-resolves hostname in `fetchUpstreamMetadata`",
        evidence_request: "worker.ts:2",
        evidence_response: "dns lookup",
        source_path: "worker.ts",
        source_start_line: 2,
      },
    });
    expect(distinctMislocated.success).toBe(true);
    expect(ctx.findings).toHaveLength(3);
    expect(ctx.findings[2].publishability).toBe("needs_verify");
    expect(ctx.findings[2].reviewAnnotation?.locationMismatch).toBe(true);
  });

  it("does NOT falsely flag valid findings >15 lines below enclosing function declaration", async () => {
    const { ToolExecutor } = await import("./tools.js");
    const root = makeWorkspace();
    const lines = [
      "export async function handleUserSearch(req: any, db: any) {",
      ...Array.from({ length: 30 }, (_, i) => `  const step${i} = ${i};`),
      "  return db.query('SELECT * FROM t WHERE q = ' + req.query.q);",
      "}",
    ];
    writeFileSync(join(root, "search.ts"), lines.join("\n") + "\n");

    const ctx = {
      target: "https://target.test",
      scanId: "enclosing-fn-ok",
      scopePath: root,
      dedupeScope: "scan" as const,
      findings: [] as any[],
      attackResults: [],
      targetInfo: {},
    };
    const executor = new ToolExecutor(ctx, null);

    const res = await executor.execute({
      name: "finding",
      arguments: {
        title: "SQL injection in `handleUserSearch`",
        severity: "high",
        category: "sql-injection",
        description: "Unsanitized req.query.q concatenated into SQL",
        evidence_request: "search.ts:32",
        evidence_response: "db.query('SELECT * FROM t WHERE q = ' + req.query.q)",
        source_path: "search.ts",
        source_start_line: 32,
      },
    });
    expect(res.success).toBe(true);
    expect(ctx.findings).toHaveLength(1);
    expect(ctx.findings[0].reviewAnnotation?.locationMismatch).toBeUndefined();
    expect(ctx.findings[0].triageNote ?? "").not.toContain("Location mismatch");
  });

  it("computes location anchor verification only once per save across dedupeFinding and verifyFindingSource", async () => {
    const { dedupeFinding, verifyFindingSource } = await import("./tools/finding-save.js");
    const root = makeWorkspace();
    const lines = Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`);
    lines[64] = "export function singleReadFn(arg: string) { return execSync(arg); }";
    const filePath = join(root, "once.ts");
    writeFileSync(filePath, lines.join("\n") + "\n");

    const ctx = {
      target: "https://target.test",
      scanId: "single-read-anchor",
      scopePath: root,
      dedupeScope: "scan" as const,
      findings: [] as any[],
      attackResults: [],
      targetInfo: {},
    } as any;
    const finding: any = {
      id: "f-once",
      templateId: "manual",
      title: "Command injection in `singleReadFn`",
      description: "`singleReadFn` executes shell command",
      severity: "high",
      category: "command-injection",
      status: "discovered",
      evidence: { request: "once.ts:5", response: "execSync(arg)" },
      timestamp: Date.now(),
      reviewAnnotation: { path: "once.ts", startLine: 5 },
    };

    expect(dedupeFinding(finding, ctx, null)).toBeNull();
    expect(finding.reviewAnnotation.locationMismatch).toBe(true);

    // Remove the file before verifyFindingSource: cached anchor must be reused without a second disk read.
    rmSync(filePath);
    await verifyFindingSource(finding, undefined, ctx);
    expect(finding.publishability).toBe("needs_verify");
    expect(finding.reviewAnnotation.locationMismatch).toBe(true);
    expect(finding.triageNote).toContain("singleReadFn:65");
  });
});
