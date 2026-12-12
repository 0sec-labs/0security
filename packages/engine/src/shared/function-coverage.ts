import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, posix, resolve, sep } from "node:path";

export type RiskySinkCategory =
  | "path-fs"
  | "exec-spawn"
  | "http-io"
  | "auth-crypto"
  | "lock-await"
  | "security-config";

export interface RiskyFunction {
  file: string;
  name: string;
  line: number;
  endLine: number;
  categories: RiskySinkCategory[];
}

export interface FunctionCoverageReport {
  totalRiskyFunctions: number;
  coveredCount: number;
  uncoveredCount: number;
  targetedFiles: string[];
  bulkSkimmedFiles: string[];
  coveredFunctions: RiskyFunction[];
  uncoveredFunctions: RiskyFunction[];
}

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FN_SCAN_LINES = 250;
const MAX_FILES_SCANNED = 500;
const MAX_GLOB_WILDCARDS = 12;
const NEVER_MATCH_RE = /(?!)/;
export const BULK_SKIM_FILE_THRESHOLD = 6;

function isRepoRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(path) &&
    !path.includes("\\") &&
    !path.split("/").includes("..")
  );
}

const PATH_FS_RE = /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|readdir|readdirSync|symlink|symlinkSync|readlink|readlinkSync|lstat|lstatSync|realpath|realpathSync|unlink|unlinkSync|rmdir|rmSync|mkdirSync|copyFile|rename|fs::|std::fs|OpenOptions|canonicalize|PathBuf|os\.path|pathlib|shutil|os\.symlink|ioutil|os\.Open|os\.ReadFile|os\.WriteFile|filepath\.Join|filepath\.Clean)\b|\.\.[/\\]/;
const EXEC_SPAWN_RE = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|child_process|Command::new|std::process|subprocess|os\.system|os\.popen|Popen|exec\.Command|syscall\.Exec|vm\.run|shell\s*=\s*True)\b|\b(?:eval|new\s+Function)\s*\(/;
const HTTP_IO_RE = /\bfetch\s*\(|\b(?:axios|http\.request|https\.request|http\.get|https\.get|reqwest|hyper|ureq|urllib|requests\.(?:get|post|put|delete|request|Session)|httpx|aiohttp|http\.Get|http\.Post|http\.Client|net::TcpStream|WebSocket|jsonrpc|ipcMain|ipcRenderer|postMessage|read_to_end|read_to_string|io\.ReadAll|Body::to_bytes)\b/i;
const AUTH_CRYPTO_RE = /\b(?:auth(?:enticate|orize|Token|Header)?|verify_?(?:token|jwt|sig|signature|hmac|auth|cert|mac)|sign_?(?:token|jwt)|jwt|jsonwebtoken|oauth|hmac|bcrypt|argon2|pbkdf2|scrypt|timingSafeEqual|ConstantTimeEq|encrypt|decrypt|cipher|crypto\.|ring::|rustls|password|secret|api_?key|private_?key|credential|auth_?token)\b/i;
const LOCK_CONSTRUCT_RE = /\b(?:Mutex|RwLock|ReentrantLock|synchronized)\b|\b(?:lock|acquire)\s*\(/;
const AWAIT_RE = /(?:\bawait\b|\.await\b)/;
const SECURITY_CONFIG_RE = /\b(?:cors|Access-Control-Allow-Origin|allowlist|whitelist|blocklist|blacklist|allowedOrigins|allowedHosts|Content-Security-Policy|SameSite|httpOnly|rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|InsecureSkipVerify|dangerouslySetInnerHTML|trustProxy|X-Frame-Options)\b/i;

const JS_CONTROL_FLOW = new Set([
  "if", "else", "for", "while", "switch", "catch", "finally", "try", "with",
  "return", "throw", "new", "await", "typeof", "delete", "super", "constructor",
]);

function classifyBody(body: string): RiskySinkCategory[] {
  const categories: RiskySinkCategory[] = [];
  if (PATH_FS_RE.test(body)) categories.push("path-fs");
  if (EXEC_SPAWN_RE.test(body)) categories.push("exec-spawn");
  if (HTTP_IO_RE.test(body)) categories.push("http-io");
  if (AUTH_CRYPTO_RE.test(body)) categories.push("auth-crypto");
  if (LOCK_CONSTRUCT_RE.test(body) && AWAIT_RE.test(body)) categories.push("lock-await");
  if (SECURITY_CONFIG_RE.test(body)) categories.push("security-config");
  return categories;
}

function braceEndLine(lines: readonly string[], startIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  const limit = Math.min(lines.length, startIdx + MAX_FN_SCAN_LINES);
  for (let i = startIdx; i < limit; i++) {
    const line = lines[i]!;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (ch === "{") {
        depth++;
        sawOpen = true;
      } else if (ch === "}") {
        depth--;
        if (sawOpen && depth <= 0) return i + 1;
      }
    }
    if (!sawOpen && i - startIdx >= 8) break;
  }
  return sawOpen ? limit : Math.min(lines.length, startIdx + 1);
}

function pythonEndLine(lines: readonly string[], startIdx: number, indentLen: number): number {
  const limit = Math.min(lines.length, startIdx + MAX_FN_SCAN_LINES);
  let lastNonEmpty = startIdx + 1;
  for (let i = startIdx + 1; i < limit; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= indentLen) return lastNonEmpty;
    lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

const RUST_FN_RE = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const PY_DEF_RE = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const GO_FUNC_RE = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(/;
const JS_FN_RE = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\(/;
const JS_ARROW_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>/;
const JS_METHOD_RE = /^\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?\([^;]*\)\s*(?::[^{;]+)?\{/;
const ROUTE_HANDLER_RE = /^\s*(?:app|router)\.(get|post|put|delete|patch|use|all)\(\s*["'`]([^"'`]+)["'`]/;

function detectLanguage(file: string): "rust" | "python" | "go" | "js" | "other" {
  const ext = extname(file).toLowerCase();
  if (ext === ".rs") return "rust";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "js";
  return "other";
}

function matchFunctionStart(
  line: string,
  lang: ReturnType<typeof detectLanguage>,
): { name: string; indentLen?: number; isPython?: boolean } | undefined {
  if (lang === "rust" || lang === "other") {
    const m = RUST_FN_RE.exec(line);
    if (m) return { name: m[1]! };
  }
  if (lang === "python" || lang === "other") {
    const m = PY_DEF_RE.exec(line);
    if (m) return { name: m[2]!, indentLen: m[1]!.length, isPython: true };
  }
  if (lang === "go" || lang === "other") {
    const m = GO_FUNC_RE.exec(line);
    if (m) return { name: m[1]! };
  }
  if (lang === "js" || lang === "other") {
    if (/^\s*declare\b/.test(line)) return undefined;
    const fn = JS_FN_RE.exec(line);
    if (fn) return { name: fn[1]! };
    const arrow = JS_ARROW_RE.exec(line);
    if (arrow) return { name: arrow[1]! };
    const method = JS_METHOD_RE.exec(line);
    if (method && !JS_CONTROL_FLOW.has(method[1]!)) return { name: method[1]! };
    const route = ROUTE_HANDLER_RE.exec(line);
    if (route) return { name: `${route[1]!.toUpperCase()} ${route[2]!}` };
  }
  return undefined;
}

/**
 * Deterministically extract security-sensitive functions, methods, and handlers
 * containing path/fs, exec/spawn, HTTP/IPC/I/O, auth/crypto, lock+await, or security config sinks.
 */
export function extractRiskyFunctions(
  folder: string,
  files: readonly string[],
  maxFiles = MAX_FILES_SCANNED,
): RiskyFunction[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(folder);
  } catch {
    return [];
  }
  const out: RiskyFunction[] = [];
  let scanned = 0;
  for (const file of files) {
    if (scanned >= maxFiles) break;
    if (!isRepoRelativePath(file)) continue;
    let text: string;
    try {
      const targetReal = realpathSync(resolve(rootReal, file));
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) continue;
      const stat = statSync(targetReal);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      text = readFileSync(targetReal, "utf8");
      scanned++;
    } catch {
      continue;
    }
    out.push(...riskyFunctionsInSource(file, text));
  }
  return out;
}

/** Inspect already captured source using the same hotspot rules as workspace scans. */
export function riskyFunctionsInSource(file: string, text: string): RiskyFunction[] {
  if (!isRepoRelativePath(file) || Buffer.byteLength(text) > MAX_FILE_BYTES) return [];
  const out: RiskyFunction[] = [];
  const lang = detectLanguage(file);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = matchFunctionStart(lines[i]!, lang);
    if (!match) continue;
    const endLine = match.isPython
      ? pythonEndLine(lines, i, match.indentLen ?? 0)
      : braceEndLine(lines, i);
    const bodyStart = Math.max(0, i - 1);
    const body = lines.slice(bodyStart, endLine).join("\n");
    const categories = classifyBody(body);
    if (categories.length === 0) continue;
    out.push({
      file,
      name: match.name,
      line: i + 1,
      endLine,
      categories,
    });
  }
  return out;
}

const READERS = new Set([
  "cat", "tac", "nl", "head", "tail", "less", "more", "bat", "batcat", "sed", "awk", "gawk", "grep", "egrep", "fgrep", "rg", "ag", "ack",
]);
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const LISTERS_TOOL = /(^|_)(ls|list|glob|find|tree|search_files|file_search|dir)/i;

function splitWords(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  let active = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === "\"" && i + 1 < text.length) cur += text[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; active = true; continue; }
    if (ch === "\\" && i + 1 < text.length) { cur += text[++i]; active = true; continue; }
    if (/\s/.test(ch)) { if (active) out.push(cur); cur = ""; active = false; continue; }
    cur += ch;
    active = true;
  }
  if (active) out.push(cur);
  return out;
}

function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === "\"") cur += command[++i] ?? "";
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; cur += ch; continue; }
    if (ch === "\\" && i + 1 < command.length) { cur += ch + command[++i]!; continue; }
    if (";|&\n()`".includes(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function globToRegex(glob: string, lenient: boolean): RegExp {
  if (!glob || glob.length > 512) return NEVER_MATCH_RE;
  const normalized = glob
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/)+/g, "**/")
    .replace(/(?:\/\*\*)+/g, "/**");
  const wildcards = (normalized.match(/\*\*|\*|\?/g) ?? []).length;
  if (wildcards > MAX_GLOB_WILDCARDS) return NEVER_MATCH_RE;
  const src = normalized
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  try {
    return new RegExp(`^${lenient ? "(?:.*/)?" : ""}${src}$`);
  } catch {
    return NEVER_MATCH_RE;
  }
}

class ScopeFileMatcher {
  private readonly byBase = new Map<string, string[]>();
  constructor(readonly files: readonly string[], private readonly folder: string) {
    for (const file of files) {
      const base = file.slice(file.lastIndexOf("/") + 1);
      this.byBase.set(base, [...(this.byBase.get(base) ?? []), file]);
    }
  }

  normalize(operand: string, cwd: string): string {
    let p = operand.replace(/^file:\/\//, "").replace(/[.,;:]+$/, "");
    const folder = this.folder.replace(/\/+$/, "");
    if (folder && p === folder) return "";
    if (folder && p.startsWith(`${folder}/`)) p = p.slice(folder.length + 1);
    else if (!p.startsWith("/") && !p.startsWith("~")) p = posix.join(cwd, p);
    return posix.normalize(p).replace(/^\.\//, "").replace(/\/+$/, "");
  }

  matchOperand(operand: string, cwd: string, into: Set<string>): void {
    if (!operand || operand.startsWith("-") || operand === "." || operand === "..") return;
    if (/[*?]/.test(operand)) {
      const p = this.normalize(operand, cwd);
      const strict = globToRegex(p, false);
      const loose = p.includes("/") ? globToRegex(p.replace(/^\/+/, ""), true) : strict;
      for (const file of this.files) if (strict.test(file) || loose.test(file)) into.add(file);
      return;
    }
    const p = this.normalize(operand, cwd);
    if (!p) return;
    const base = p.slice(p.lastIndexOf("/") + 1);
    for (const file of this.byBase.get(base) ?? []) {
      if (file === p || p.endsWith(`/${file}`) || file.endsWith(`/${p}`)) into.add(file);
    }
  }

  under(root: string, cwd: string, namePatterns: RegExp[]): string[] {
    const dir = root === "." || root === "" ? cwd : this.normalize(root, cwd);
    const prefix = dir && dir !== "." ? `${dir}/` : "";
    return this.files.filter((file) => {
      if (prefix && !file.startsWith(prefix)) return false;
      if (!namePatterns.length) return true;
      const base = file.slice(file.lastIndexOf("/") + 1);
      return namePatterns.some((re) => re.test(base));
    });
  }
}

function extractCommandReadFiles(command: string, matcher: ScopeFileMatcher): Set<string> {
  const parts = splitSegments(command).map(splitWords);
  const read = new Set<string>();
  let cwd = "";
  const hasReader = parts.some((part) => part.some((w) => READERS.has(posix.basename(w))));
  const bulkFeeds = /(?:\bxargs\b|-exec(?:dir)?\b|\bwhile\s+read\b|\$\(|`)/.test(command) && hasReader;

  for (const part of parts) {
    let idx = 0;
    while (idx < part.length && /^(?:[A-Za-z_][A-Za-z0-9_]*=.*|sudo|env|command|time|nice|exec|builtin)$/.test(part[idx]!)) idx++;
    const head = part.slice(idx);
    const name = posix.basename(head[0] ?? "");
    if (name === "cd") {
      const target = head[1];
      if (target && !target.startsWith("-")) {
        const to = matcher.normalize(target, cwd);
        cwd = to === "." ? "" : to;
      }
      continue;
    }
    if (name === "for") {
      const at = head.indexOf("in");
      if (at > 0 && hasReader) {
        for (const w of head.slice(at + 1)) if (w !== "do") matcher.matchOperand(w, cwd, read);
      }
      continue;
    }
    if (READERS.has(name)) {
      let skipNext = false;
      let skippedPattern = !SEARCHERS.has(name) && !new Set(["sed", "awk", "gawk"]).has(name);
      for (const word of head.slice(1)) {
        if (skipNext) { skipNext = false; continue; }
        if (word === "-n" || word === "-c" || word === "-e" || word === "-f" || word === "-g" || word === "--glob") {
          if (word === "-e" || word === "-f") skippedPattern = true;
          skipNext = true;
          continue;
        }
        if (word.startsWith("-")) continue;
        if (!skippedPattern) { skippedPattern = true; continue; }
        matcher.matchOperand(word, cwd, read);
      }
      continue;
    }
    if (name === "xargs" && head.slice(1).some((w) => READERS.has(posix.basename(w)))) {
      for (const w of head.slice(1)) matcher.matchOperand(w, cwd, read);
    }
    if (bulkFeeds && name === "find") {
      const rest = head.slice(1);
      const roots: string[] = [];
      for (const w of rest) { if (w.startsWith("-") || w === "(" || w === "!") break; roots.push(w); }
      const names: RegExp[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (/^-i?name$/.test(rest[i]!) && rest[i + 1]) names.push(globToRegex(rest[i + 1]!, false));
      }
      for (const r of roots.length ? roots : ["."]) {
        for (const f of matcher.under(r, cwd, names)) read.add(f);
      }
    }
    if (bulkFeeds && name === "git" && head.includes("ls-files")) {
      for (const f of matcher.files) read.add(f);
    }
  }

  return read;
}

function classifyToolCalls(
  scopeFiles: readonly string[],
  callsText: string,
  folder: string,
): { targetedFiles: Set<string>; bulkSkimmedFiles: Set<string> } {
  const matcher = new ScopeFileMatcher(scopeFiles, folder);
  const targetedFiles = new Set<string>();
  const bulkReadFiles = new Set<string>();

  for (const line of callsText.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    const tool = tab > 0 && /^[\w.:-]*$/.test(line.slice(0, tab)) ? line.slice(0, tab) : "";
    const body = tab > 0 && tool !== "" || tab === 0 ? line.slice(tab + 1) : line;
    let input: unknown;
    try { input = JSON.parse(body); } catch { input = undefined; }

    if (/spawn|agent|worker|delegate/i.test(tool) && input && typeof input === "object") {
      for (const match of body.replace(/\\"/g, " ").matchAll(/[\w.@+~/-]*[./][\w.@+~/-]*/g)) {
        matcher.matchOperand(match[0], "", targetedFiles);
      }
      continue;
    }

    const lineFiles = new Set<string>();
    if (typeof input === "string") {
      for (const f of extractCommandReadFiles(input, matcher)) lineFiles.add(f);
    } else if (input && typeof input === "object") {
      const json = input as Record<string, unknown>;
      let ran = false;
      for (const key of ["command", "cmd", "script", "code"]) {
        if (typeof json[key] === "string") {
          for (const f of extractCommandReadFiles(json[key] as string, matcher)) lineFiles.add(f);
          ran = true;
        }
      }
      if (Array.isArray(json.command) && json.command.every((w) => typeof w === "string")) {
        for (const f of extractCommandReadFiles((json.command as string[]).join(" "), matcher)) lineFiles.add(f);
        ran = true;
      }
      if (!ran || typeof json.path === "string") {
        if (!LISTERS_TOOL.test(tool) || /read|view|cat|open/i.test(tool)) {
          for (const key of ["path", "file", "file_path", "filePath", "filepath", "filename", "target", "uri"]) {
            if (typeof json[key] === "string") matcher.matchOperand(json[key] as string, "", lineFiles);
          }
          for (const key of ["paths", "files", "file_paths"]) {
            if (Array.isArray(json[key])) {
              for (const item of json[key] as unknown[]) {
                if (typeof item === "string") matcher.matchOperand(item, "", lineFiles);
              }
            }
          }
        }
      }
    } else {
      for (const f of extractCommandReadFiles(body, matcher)) lineFiles.add(f);
    }

    const dest = lineFiles.size >= BULK_SKIM_FILE_THRESHOLD ? bulkReadFiles : targetedFiles;
    for (const f of lineFiles) dest.add(f);
  }

  const bulkSkimmedFiles = new Set<string>();
  for (const f of bulkReadFiles) {
    if (!targetedFiles.has(f)) bulkSkimmedFiles.add(f);
  }
  return { targetedFiles, bulkSkimmedFiles };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fnNameAppearsInText(name: string, text: string): boolean {
  if (!text || !name || name.length < 3) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`);
  return re.test(text);
}

/**
 * Evaluate function-level coverage across `scopeFiles`:
 * - Detects bulk-skimmed files (>= 6 files concatenated in one command without a targeted read/subagent slice)
 * - Classifies each risky function as covered if its file had a targeted read/subagent slice
 *   OR its function name appears in tool calls / assistant text.
 */
export function evaluateFunctionCoverage(
  folder: string,
  scopeFiles: readonly string[],
  callsText: string,
  assistantText?: string,
): FunctionCoverageReport {
  const riskyFunctions = extractRiskyFunctions(folder, scopeFiles);
  const { targetedFiles, bulkSkimmedFiles } = classifyToolCalls(scopeFiles, callsText, folder);

  const coveredFunctions: RiskyFunction[] = [];
  const uncoveredFunctions: RiskyFunction[] = [];

  for (const fn of riskyFunctions) {
    const covered = targetedFiles.has(fn.file)
      || fnNameAppearsInText(fn.name, callsText)
      || (typeof assistantText === "string" && fnNameAppearsInText(fn.name, assistantText));
    if (covered) coveredFunctions.push(fn);
    else uncoveredFunctions.push(fn);
  }

  return {
    totalRiskyFunctions: riskyFunctions.length,
    coveredCount: coveredFunctions.length,
    uncoveredCount: uncoveredFunctions.length,
    targetedFiles: [...targetedFiles].sort(),
    bulkSkimmedFiles: [...bulkSkimmedFiles].sort(),
    coveredFunctions,
    uncoveredFunctions,
  };
}

const CATEGORY_PRIORITY: Record<RiskySinkCategory, number> = {
  "exec-spawn": 6,
  "auth-crypto": 5,
  "path-fs": 4,
  "http-io": 3,
  "lock-await": 2,
  "security-config": 1,
};

function riskScore(fn: RiskyFunction): number {
  return fn.categories.reduce((sum, cat) => sum + CATEGORY_PRIORITY[cat], 0);
}

/**
 * Format a bounded follow-up prompt naming uncovered high-risk functions and/or bulk-skimmed files.
 * Returns `undefined` when all risky functions are covered and no files were bulk-skimmed.
 */
export function formatHotspotFollowUp(
  report: FunctionCoverageReport,
  limit = 15,
): string | undefined {
  if (report.uncoveredFunctions.length === 0 && report.bulkSkimmedFiles.length === 0) {
    return undefined;
  }

  const lines: string[] = ["Targeted hotspot inspection required before finishing:"];

  if (report.bulkSkimmedFiles.length > 0) {
    const shownBulk = report.bulkSkimmedFiles.slice(0, limit);
    const extraBulk = report.bulkSkimmedFiles.length - shownBulk.length;
    lines.push(
      `Bulk-skimmed files (read only in a multi-file batch without targeted review): ${shownBulk.join(", ")}${extraBulk > 0 ? `, and ${extraBulk} more` : ""}`,
    );
  }

  if (report.uncoveredFunctions.length > 0) {
    const ranked = [...report.uncoveredFunctions].sort((a, b) => riskScore(b) - riskScore(a) || a.file.localeCompare(b.file) || a.line - b.line);
    const shown = ranked.slice(0, limit);
    lines.push("Uncovered high-risk functions/handlers:");
    for (const fn of shown) {
      lines.push(`- ${fn.file}:${fn.line} ${fn.name} [${fn.categories.join(", ")}]`);
    }
    if (ranked.length > shown.length) {
      lines.push(`- and ${ranked.length - shown.length} more`);
    }
  }

  lines.push("Inspect each flagged function/file directly in a targeted read slice, verify untrusted inputs to its sinks, record any findings, and update your summary.");
  return lines.join("\n");
}
