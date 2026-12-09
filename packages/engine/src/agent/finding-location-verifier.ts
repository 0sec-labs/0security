import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isRepoRelativePath } from "../findings-parser.js";
import type { FindingSimilarityCandidate } from "./tools-helpers.js";

const MAX_VERIFY_FILE_BYTES = 2 * 1024 * 1024;
const LINE_WINDOW_PADDING = 15;
const MAX_ENCLOSING_SCAN_LINES = 500;
const SAME_FILE_PROXIMITY_LINES = 12;

const RUST_FN_DECL_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const PY_DEF_DECL_RE = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const GO_FUNC_DECL_RE = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(/;
const JS_FN_DECL_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\(/;
const JS_ARROW_DECL_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>/;
const METHOD_DECL_RE = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|readonly|override|virtual|async|synchronized|get|set)\s+)*(?:[A-Za-z_$][\w$<>[\],\s.?]*\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\([^;]*\)\s*(?::[^{;]+)?\{/;
const DECL_CONTROL_FLOW = new Set([
  "if", "else", "for", "while", "switch", "catch", "finally", "try", "with",
  "return", "throw", "new", "await", "typeof", "delete", "super", "constructor",
  "match", "synchronized", "lock", "using",
]);

const GENERIC_SYMBOLS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "self", "true", "false",
  "null", "none", "void", "undefined", "nan", "error", "err", "msg", "data", "body",
  "head", "path", "file", "line", "code", "text", "name", "type", "value", "values",
  "key", "keys", "item", "items", "list", "dict", "map", "set", "obj", "arg", "args",
  "param", "params", "query", "input", "output", "result", "response", "request",
  "user", "users", "admin", "role", "auth", "token", "url", "uri", "api", "app",
  "http", "https", "get", "post", "put", "delete", "patch", "options", "json", "html",
  "xml", "sql", "xss", "ssrf", "csrf", "idor", "rce", "lfi", "rfi", "xxe",
  "const", "let", "var", "function", "return", "async", "await", "import", "export",
  "class", "struct", "enum", "trait", "impl", "pub", "mod", "crate", "use", "match",
  "if", "else", "elif", "for", "while", "loop", "break", "continue", "switch", "case",
  "try", "catch", "finally", "throw", "raise", "new", "typeof", "sizeof", "default",
  "string", "number", "boolean", "object", "array", "any", "never", "unknown",
  "str", "int", "bool", "float", "bytes", "usize", "isize", "u8", "u16", "u32", "u64",
  "i8", "i16", "i32", "i64", "test", "spec", "main", "init", "run", "call", "read",
  "write", "open", "close", "send", "recv", "start", "stop", "check", "valid", "invalid",
]);

const FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|kt|php|c|cc|cpp|h|hpp|cs|swift|sql|sh|bash|ya?ml|toml|json|md|txt|xml|html|css|tf|vue|svelte)(?::\d+(?:-\d+)?)?$/i;

function isBareFilePath(token: string): boolean {
  if (token.includes("::")) return false;
  if (/^https?:\/\//i.test(token)) return true;
  if (token.startsWith("./") || token.startsWith("../") || token.startsWith("/")) return true;
  if (token.includes("/") && !token.includes("(")) return true;
  return FILE_EXT_RE.test(token);
}

function addSymbol(target: Set<string>, raw: string, forceKeepShort = false): void {
  const cleaned = raw.trim().replace(/[();,.:]+$/, "");
  if (!cleaned) return;
  if (isBareFilePath(cleaned)) return;
  const lower = cleaned.toLowerCase();
  if (GENERIC_SYMBOLS.has(lower)) return;
  if (!forceKeepShort && cleaned.length < 3) return;
  if (!/^[A-Za-z_$][A-Za-z0-9_$:]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(cleaned)) return;
  target.add(cleaned);
}

/**
 * Extract concrete code identifiers cited in prose or evidence:
 * - backticked identifiers (e.g. `` `foo_bar` ``, `` `parseToken()` ``, `` `Type::method` ``)
 * - Rust/C++ qualified symbols (`Type::method`)
 * - explicit `fn foo`, `def bar`, `function baz`, `func qux` declarations
 * - snake_case and camelCase code identifiers
 * Excludes generic English/keywords and bare file paths.
 */
export function extractCitedCodeSymbols(text: string): string[] {
  if (!text || typeof text !== "string") return [];
  const symbols = new Set<string>();

  // 1. Backticked spans
  for (const match of text.matchAll(/`([^`\n]{2,120})`/g)) {
    const span = match[1]!.trim();
    if (!span || isBareFilePath(span)) continue;
    // Strip trailing call parens like `foo_bar(a, b)` -> `foo_bar`
    const callHead = /^([A-Za-z_$][A-Za-z0-9_$]*(?:::[A-Za-z_][A-Za-z0-9_]*)*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*)\s*\([^)]*\)$/.exec(span);
    if (callHead) {
      const expr = callHead[1]!;
      if (expr.includes("::")) addSymbol(symbols, expr, true);
      else if (expr.includes(".")) {
        const tail = expr.split(".").at(-1)!;
        addSymbol(symbols, tail);
      } else {
        addSymbol(symbols, expr);
      }
      continue;
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/.test(span)) {
      addSymbol(symbols, span);
      continue;
    }
    // Extract declaration or concrete identifiers inside backticked code snippet
    for (const decl of span.matchAll(/\b(?:fn|def|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
      addSymbol(symbols, decl[1]!, true);
    }
    for (const qual of span.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+)\b/g)) {
      addSymbol(symbols, qual[1]!, true);
    }
    for (const ident of span.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b/g)) {
      addSymbol(symbols, ident[1]!);
    }
  }

  // 2. Explicit `fn foo`, `def bar`, `function baz`, `func qux`
  for (const match of text.matchAll(/\b(?:fn|def|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    addSymbol(symbols, match[1]!, true);
  }
  for (const match of text.matchAll(/\bfunc\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    addSymbol(symbols, match[1]!, true);
  }

  // 3. Qualified `Type::method`
  for (const match of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+)\b/g)) {
    const q = match[1]!;
    if (!/^(?:https?|std|core|alloc)::/i.test(q)) addSymbol(symbols, q, true);
  }

  // 4. Unbackticked snake_case / camelCase identifiers outside query strings and paths
  const stripped = text.replace(/https?:\/\/\S+/g, " ");
  for (const match of stripped.matchAll(/(?<![/?&=.-])\b([a-z][a-z0-9]*_[a-z0-9_]+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)\b(?![=])/g)) {
    addSymbol(symbols, match[1]!);
  }

  return [...symbols];
}

export interface VerifyFindingLocationInput {
  workspaceRoot: string;
  sourcePath: string;
  sourceStartLine: number;
  sourceEndLine?: number;
  title?: string;
  description?: string;
  evidence?: { request?: string; response?: string; analysis?: string } | string;
}

export interface LocationAnchorMatch {
  symbol: string;
  line: number;
}

export interface LocationAnchorResult {
  grounded: boolean;
  citedSymbols: string[];
  actualMatches: LocationAnchorMatch[];
  warning?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function symbolMatchPatterns(symbol: string): RegExp[] {
  const exact = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`);
  if (!symbol.includes("::")) return [exact];
  const method = symbol.split("::").at(-1)!;
  if (method.length < 3 || GENERIC_SYMBOLS.has(method.toLowerCase())) return [exact];
  return [exact, new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(method)}(?![A-Za-z0-9_$])`)];
}

function combineEvidenceText(evidence: VerifyFindingLocationInput["evidence"]): string {
  if (typeof evidence === "string") return evidence;
  if (!evidence) return "";
  return [evidence.request, evidence.response, evidence.analysis].filter(Boolean).join("\n");
}

function matchDeclarationLine(
  line: string,
  isPython: boolean,
): { indentLen?: number; isPython?: boolean } | undefined {
  if (isPython) {
    const py = PY_DEF_DECL_RE.exec(line);
    if (py) return { indentLen: py[1]!.length, isPython: true };
    return undefined;
  }
  if (/^\s*declare\b/.test(line)) return undefined;
  if (RUST_FN_DECL_RE.test(line)) return {};
  if (GO_FUNC_DECL_RE.test(line)) return {};
  if (JS_FN_DECL_RE.test(line)) return {};
  if (JS_ARROW_DECL_RE.test(line)) return {};
  const method = METHOD_DECL_RE.exec(line);
  if (method && !DECL_CONTROL_FLOW.has(method[1]!)) return {};
  return undefined;
}

function braceEventsOnLine(line: string): Array<1 | -1> {
  const events: Array<1 | -1> = [];
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") events.push(1);
    else if (ch === "}") events.push(-1);
  }
  return events;
}

function enclosesRangePython(
  lines: readonly string[],
  declIdx: number,
  declIndent: number,
  endLine: number,
): boolean {
  const targetEndIdx = Math.min(lines.length - 1, endLine - 1);
  for (let i = declIdx + 1; i <= targetEndIdx; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= declIndent) return false;
  }
  return true;
}

function enclosesRangeBrace(
  lines: readonly string[],
  declIdx: number,
  endLine: number,
): boolean {
  const targetEndIdx = Math.min(lines.length - 1, endLine - 1);
  let depth = 0;
  let sawOpen = false;
  for (let i = declIdx; i <= targetEndIdx; i++) {
    for (const delta of braceEventsOnLine(lines[i]!)) {
      if (delta === 1) {
        depth++;
        sawOpen = true;
      } else {
        depth--;
        if (sawOpen && depth <= 0) {
          return i === targetEndIdx;
        }
      }
    }
    if (!sawOpen && i - declIdx >= 15) return false;
  }
  return sawOpen && depth > 0;
}

function findEnclosingDeclarationLines(
  lines: readonly string[],
  sourcePath: string,
  start: number,
  end: number,
): string[] {
  const isPython = sourcePath.toLowerCase().endsWith(".py");
  const fromIdx = Math.min(lines.length - 1, start - 1);
  const minIdx = Math.max(0, fromIdx - MAX_ENCLOSING_SCAN_LINES);
  const enclosing: string[] = [];
  for (let idx = fromIdx; idx >= minIdx; idx--) {
    const line = lines[idx]!;
    const decl = matchDeclarationLine(line, isPython);
    if (!decl) continue;
    const covers = decl.isPython
      ? enclosesRangePython(lines, idx, decl.indentLen ?? 0, end)
      : enclosesRangeBrace(lines, idx, end);
    if (covers) enclosing.push(line);
  }
  return enclosing;
}

/**
 * Verify that concrete code symbols cited by a finding appear near its cited source lines.
 * Safely contains paths inside `workspaceRoot` and never throws on missing or unreadable files.
 */
export function verifyFindingLocationAnchors(input: VerifyFindingLocationInput): LocationAnchorResult {
  const combinedText = [input.title, input.description, combineEvidenceText(input.evidence)]
    .filter(Boolean)
    .join("\n");
  const citedSymbols = extractCitedCodeSymbols(combinedText);

  if (!input.workspaceRoot || !input.sourcePath || !isRepoRelativePath(input.sourcePath)) {
    return {
      grounded: false,
      citedSymbols,
      actualMatches: [],
      warning: "source_path escapes workspace root or is invalid",
    };
  }

  let lines: string[];
  try {
    const rootReal = realpathSync(input.workspaceRoot);
    const targetReal = realpathSync(resolve(rootReal, input.sourcePath));
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
      return {
        grounded: false,
        citedSymbols,
        actualMatches: [],
        warning: `source_path ${input.sourcePath} resolves outside workspace root`,
      };
    }
    const stat = statSync(targetReal);
    if (!stat.isFile() || stat.size > MAX_VERIFY_FILE_BYTES) {
      return { grounded: true, citedSymbols, actualMatches: [] };
    }
    const raw = readFileSync(targetReal, "utf8").replace(/\r\n/g, "\n");
    lines = raw.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  } catch {
    return { grounded: true, citedSymbols, actualMatches: [] };
  }

  if (citedSymbols.length === 0 || lines.length === 0) {
    return { grounded: true, citedSymbols, actualMatches: [] };
  }

  const start = Math.max(1, Math.floor(input.sourceStartLine));
  const end = Math.max(start, Math.floor(input.sourceEndLine ?? start));
  const winStart = Math.max(1, start - LINE_WINDOW_PADDING);
  const winEnd = Math.min(lines.length, end + LINE_WINDOW_PADDING);

  for (const symbol of citedSymbols) {
    const patterns = symbolMatchPatterns(symbol);
    for (let line = winStart; line <= winEnd; line++) {
      const text = lines[line - 1] ?? "";
      if (patterns.some((re) => re.test(text))) {
        return { grounded: true, citedSymbols, actualMatches: [] };
      }
    }
  }

  const enclosingLines = findEnclosingDeclarationLines(lines, input.sourcePath, start, end);
  if (enclosingLines.length > 0) {
    for (const symbol of citedSymbols) {
      const patterns = symbolMatchPatterns(symbol);
      if (enclosingLines.some((declLine) => patterns.some((re) => re.test(declLine)))) {
        return { grounded: true, citedSymbols, actualMatches: [] };
      }
    }
  }

  const actualMatches: LocationAnchorMatch[] = [];
  const seen = new Set<string>();
  for (const symbol of citedSymbols) {
    const patterns = symbolMatchPatterns(symbol);
    for (const pattern of patterns) {
      let foundForSymbol = false;
      for (let line = 1; line <= lines.length; line++) {
        if (pattern.test(lines[line - 1] ?? "")) {
          const key = `${symbol}:${line}`;
          if (!seen.has(key)) {
            seen.add(key);
            actualMatches.push({ symbol, line });
          }
          foundForSymbol = true;
          break;
        }
      }
      if (foundForSymbol || actualMatches.length >= 10) break;
    }
    if (actualMatches.length >= 10) break;
  }

  const citedPreview = citedSymbols.slice(0, 4).join(", ");
  const warning = actualMatches.length > 0
    ? `Location mismatch in ${input.sourcePath}: cited lines ${start}-${end} do not contain ${citedPreview}; found at ${actualMatches.slice(0, 4).map((m) => `${m.symbol}:${m.line}`).join(", ")}. Update source_start_line/source_end_line.`
    : `Location mismatch in ${input.sourcePath}: cited lines ${start}-${end} do not contain ${citedPreview}.`;

  return {
    grounded: false,
    citedSymbols,
    actualMatches,
    warning,
  };
}

const TITLE_STOP = new Set([
  "a", "an", "the", "in", "on", "of", "to", "via", "by", "for", "and", "or",
  "is", "are", "can", "may", "that", "with", "from", "into", "at", "as", "be",
  "any", "all", "allows", "allow", "permits", "permit", "enables", "enable",
  "leads", "lead", "lets", "let", "unauthenticated", "authenticated", "public",
  "user", "users",
]);

function meaningfulTitleTokens(title: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!title) return out;
  for (const raw of title.toLowerCase().split(/[^a-z0-9$]+/)) {
    if (!raw || TITLE_STOP.has(raw)) continue;
    if (raw.length < 2 && !/\d/.test(raw)) continue;
    const stemmed = raw.length > 3
      ? raw.replace(/ies$/, "y").replace(/(ing|ed|es|s)$/, "")
      : raw;
    if (stemmed) out.add(stemmed);
  }
  return out;
}

function titleTokenJaccard(a: string | null | undefined, b: string | null | undefined): number {
  const x = meaningfulTitleTokens(a);
  const y = meaningfulTitleTokens(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const token of x) if (y.has(token)) shared++;
  return shared / (x.size + y.size - shared);
}

interface ParsedAnnotation {
  path: string;
  start: number;
  end: number;
  locationMismatch: boolean;
}

function parseCandidateAnnotation(candidate: FindingSimilarityCandidate): ParsedAnnotation | undefined {
  let value = candidate.reviewAnnotation;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== "object") return undefined;
  const { path, startLine, endLine, locationMismatch } = value as {
    path?: unknown;
    startLine?: unknown;
    endLine?: unknown;
    locationMismatch?: unknown;
  };
  if (typeof path !== "string" || !path || typeof startLine !== "number") return undefined;
  return {
    path,
    start: startLine,
    end: typeof endLine === "number" && endLine >= startLine ? endLine : startLine,
    locationMismatch: locationMismatch === true || candidate.locationMismatch === true,
  };
}

function candidateText(candidate: FindingSimilarityCandidate): string {
  const req = candidate.evidenceRequest ?? candidate.evidence?.request;
  const res = candidate.evidenceResponse ?? candidate.evidence?.response;
  const analysis = candidate.evidenceAnalysis ?? candidate.evidence?.analysis;
  return [candidate.title, candidate.description, req, res, analysis].filter(Boolean).join("\n");
}

function countSharedSymbols(a: FindingSimilarityCandidate, b: FindingSimilarityCandidate): number {
  const left = new Set(extractCitedCodeSymbols(candidateText(a)));
  const right = new Set(extractCitedCodeSymbols(candidateText(b)));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const sym of left) if (right.has(sym)) shared++;
  return shared;
}

function hasDisjointTitleSymbols(a: FindingSimilarityCandidate, b: FindingSimilarityCandidate): boolean {
  const left = new Set(extractCitedCodeSymbols(a.title ?? ""));
  const right = new Set(extractCitedCodeSymbols(b.title ?? ""));
  if (!left.size || !right.size) return false;
  for (const sym of left) if (right.has(sym)) return false;
  return true;
}

const ADVISORY_ID_RE = /\b(?:GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d{4,})\b/gi;

function hasDifferentAdvisoryIds(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = new Set((a ?? "").match(ADVISORY_ID_RE)?.map((s) => s.toUpperCase()) ?? []);
  const right = new Set((b ?? "").match(ADVISORY_ID_RE)?.map((s) => s.toUpperCase()) ?? []);
  if (!left.size || !right.size) return false;
  return ![...left].some((id) => right.has(id));
}

export interface SemanticDuplicateOptions {
  /** When false, skip pure line-window proximity (used when caller did not enable location dedup). */
  allowLineProximity?: boolean;
}

/**
 * Determine whether two findings describe the same underlying root cause:
 * - Requires matching non-empty categories and no conflicting advisory IDs.
 * - Same file: (a) line ranges within <= 12 lines with title Jaccard >= 0.45,
 *   (b) non-proximate without disjoint title symbols: >= 1 shared concrete symbol + title Jaccard >= 0.65,
 *   or (c) >= 2 shared concrete symbols + title Jaccard >= 0.40.
 * - Cross-file / mis-located (without disjoint title symbols): either finding has `locationMismatch`
 *   with (>= 1 shared symbol + title Jaccard >= 0.45, or >= 2 shared symbols + title Jaccard >= 0.30),
 *   or >= 2 shared code symbols + title Jaccard >= 0.60 against a grounded finding.
 */
export function isSemanticRootCauseDuplicate(
  existing: FindingSimilarityCandidate,
  incoming: FindingSimilarityCandidate,
  options: SemanticDuplicateOptions = {},
): boolean {
  if (!existing.category || !incoming.category || existing.category !== incoming.category) return false;
  if (hasDifferentAdvisoryIds(existing.title, incoming.title)) return false;
  const jaccard = titleTokenJaccard(existing.title, incoming.title);

  const existingLoc = parseCandidateAnnotation(existing);
  const incomingLoc = parseCandidateAnnotation(incoming);
  const sharedSymbols = countSharedSymbols(existing, incoming);
  const allowLineProximity = options.allowLineProximity ?? true;
  const existingMismatch = existingLoc?.locationMismatch === true || existing.locationMismatch === true;
  const incomingMismatch = incomingLoc?.locationMismatch === true || incoming.locationMismatch === true;

  if (existingLoc && incomingLoc && existingLoc.path === incomingLoc.path) {
    const gap = Math.max(0, incomingLoc.start - existingLoc.end, existingLoc.start - incomingLoc.end);
    if (allowLineProximity && gap <= SAME_FILE_PROXIMITY_LINES && jaccard >= 0.45) return true;
    if (hasDisjointTitleSymbols(existing, incoming)) return false;
    if (sharedSymbols >= 1 && jaccard >= 0.65) return true;
    if (sharedSymbols >= 2 && jaccard >= 0.40) return true;
    return false;
  }

  if (hasDisjointTitleSymbols(existing, incoming)) return false;

  if (incomingMismatch || existingMismatch) {
    if (sharedSymbols >= 1 && jaccard >= 0.45) return true;
    if (sharedSymbols >= 2 && jaccard >= 0.30) return true;
    return false;
  }

  if (!existingMismatch && sharedSymbols >= 2 && jaccard >= 0.60) return true;
  return false;
}
