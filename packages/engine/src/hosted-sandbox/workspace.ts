import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export interface HostedWorkspaceCaps {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  /** Bounds on the walk itself, which counts excluded, ignored and skipped entries too. */
  maxEntries: number;
  maxDirectories: number;
  maxDepth: number;
  /** Total size of every regular file examined (uploaded or not). */
  maxScanBytes: number;
  /** How many skipped entries are listed; the rest are only counted. */
  maxSkippedListed: number;
}
export const DEFAULT_HOSTED_WORKSPACE_CAPS: Readonly<HostedWorkspaceCaps> = Object.freeze({
  maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxFiles: 2000,
  maxEntries: 50_000, maxDirectories: 5_000, maxDepth: 40, maxScanBytes: 2 * 1024 * 1024 * 1024, maxSkippedListed: 200,
});
const MAX_GITIGNORE_BYTES = 64 * 1024;
const MAX_IGNORE_LINE = 500;
const MAX_IGNORE_RULES = 2_000;

export interface HostedWorkspaceEntry { path: string; bytes: number }
export interface HostedWorkspaceSkip { path: string; reason: string }
export interface HostedWorkspaceManifest { root: string; files: HostedWorkspaceEntry[]; skipped: HostedWorkspaceSkip[]; /** Skipped entries in all, including those past the listing cap. */ skippedTotal: number; bytes: number }

const EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", ".0", ".ssh", ".aws", ".gnupg", ".docker", ".kube", ".config", ".codex", ".claude"]);
const SECRET_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|credentials(?:\..*)?|secrets?\.(?:json|ya?ml|toml)|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfstate|tfvars))$/i;
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template)$/i;

/** One .gitignore line, matched against the path relative to the folder holding the file (`base`). Negation is honoured; Git's rule that a file cannot be re-included under an ignored folder holds because ignored folders are not entered. */
interface IgnoreRule { negate: boolean; directoryOnly: boolean; regex: RegExp; base: string }
function toRule(line: string, base: string): IgnoreRule | undefined {
  let text = line.replace(/\r$/, "");
  if (!text.trim() || text.startsWith("#")) return undefined;
  text = text.replace(/(?<!\\)\s+$/, "");
  let negate = false;
  if (text.startsWith("!")) { negate = true; text = text.slice(1); }
  const directoryOnly = text.endsWith("/");
  if (directoryOnly) text = text.slice(0, -1);
  const anchored = text.includes("/");
  text = text.replace(/^\//, "");
  let body = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "*" && text[i + 1] === "*") { body += ".*"; i++; if (text[i + 1] === "/") i++; }
    else if (c === "*") body += "[^/]*";
    else if (c === "?") body += "[^/]";
    else if (c === "\\" && i + 1 < text.length) body += text[++i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    else body += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return { negate, directoryOnly, base, regex: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`) };
}
function ignored(rules: readonly IgnoreRule[], relPath: string, isDirectory: boolean): boolean {
  let result = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    const local = rule.base ? (relPath.startsWith(`${rule.base}/`) ? relPath.slice(rule.base.length + 1) : undefined) : relPath;
    if (local !== undefined && rule.regex.test(local)) result = !rule.negate;
  }
  return result;
}

export function isSecretFileName(name: string): boolean {
  return SECRET_NAME.test(name) && !ENV_TEMPLATE.test(name);
}

/**
 * Lists exactly what would be uploaded. Regular files only (no symlinks), nothing matched by the workspace's
 * .gitignore files, no Git metadata, no dependency folders, no likely secret files, nothing over the per-file cap.
 * More than the total or file-count cap refuses the whole upload instead of truncating it.
 */
export async function collectHostedWorkspace(workspace: string, caps: Partial<HostedWorkspaceCaps> = {}): Promise<HostedWorkspaceManifest> {
  const limits = { ...DEFAULT_HOSTED_WORKSPACE_CAPS, ...caps };
  for (const [key, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid hosted sandbox cap: ${key}`);
  const root = await realpath(workspace);
  if (!(await lstat(root)).isDirectory()) throw new Error("The hosted sandbox workspace must be a folder.");
  const files: HostedWorkspaceEntry[] = [];
  const skipped: HostedWorkspaceSkip[] = [];
  let skippedTotal = 0;
  let bytes = 0;
  let entriesSeen = 0;
  let directories = 0;
  let scanBytes = 0;
  const refuse = (what: string): never => { throw new Error(`The workspace is too large to scan safely (${what}). Nothing was uploaded; point at a smaller folder or fix that file. No rule is ever skipped, so the upload is refused instead.`); };
  const skip = (path: string, reason: string): void => { skippedTotal++; if (skipped.length < limits.maxSkippedListed) skipped.push({ path, reason }); };

  /** Every problem with an ignore file refuses the whole run: dropping a rule could upload a file the rule excluded. */
  async function readIgnoreFile(path: string, label: string): Promise<string | undefined> {
    let info;
    try { info = await lstat(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return refuse(`${label} cannot be read`);
    }
    if (!info.isFile()) return refuse(`${label} is not a regular file`);
    if (info.size > MAX_GITIGNORE_BYTES) return refuse(`${label} is over ${MAX_GITIGNORE_BYTES} bytes`);
    let handle;
    try { handle = await open(path, "r"); } catch { return refuse(`${label} cannot be read`); }
    try {
      const buffer = Buffer.alloc(MAX_GITIGNORE_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_GITIGNORE_BYTES) return refuse(`${label} is over ${MAX_GITIGNORE_BYTES} bytes`);
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) return refuse(`${label} is not text`);
      try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return refuse(`${label} is not valid UTF-8`); }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("The workspace is too large")) throw error;
      return refuse(`${label} cannot be read`);
    } finally { await handle.close().catch(() => undefined); }
  }

  /** Parses every line. A line over the limit or one that cannot be compiled refuses; none is skipped. */
  function parseIgnore(text: string, rel: string, label: string): IgnoreRule[] {
    const rules: IgnoreRule[] = [];
    for (const [index, line] of text.split("\n").entries()) {
      if (line.length > MAX_IGNORE_LINE) return refuse(`${label} line ${index + 1} is over ${MAX_IGNORE_LINE} characters`);
      let rule: IgnoreRule | undefined;
      try { rule = toRule(line, rel); } catch { return refuse(`${label} line ${index + 1} cannot be parsed`); }
      if (rule) rules.push(rule);
    }
    return rules;
  }

  async function walk(dir: string, inherited: readonly IgnoreRule[], depth: number): Promise<void> {
    if (depth > limits.maxDepth) refuse(`nested deeper than ${limits.maxDepth} folders`);
    if (++directories > limits.maxDirectories) refuse(`more than ${limits.maxDirectories} folders`);
    const rel = relative(root, dir).split(sep).join("/");
    const label = rel ? `${rel}/.gitignore` : ".gitignore";
    let rules = inherited;
    const text = await readIgnoreFile(join(dir, ".gitignore"), label);
    if (text !== undefined) {
      const own = parseIgnore(text, rel, label);
      if (inherited.length + own.length > MAX_IGNORE_RULES) refuse(`${label} brings the rules past ${MAX_IGNORE_RULES}`);
      rules = [...inherited, ...own];
    }
    // Stream the directory and count every entry as it arrives, so a folder with millions of names stops at the cap
    // instead of being read into memory first.
    const entries = [];
    const handle = await opendir(dir);
    try {
      for await (const entry of handle) {
        if (++entriesSeen > limits.maxEntries) refuse(`more than ${limits.maxEntries} entries examined`);
        entries.push(entry);
      }
    } finally { await handle.close().catch(() => undefined); }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { skip(relPath, "symbolic link"); continue; }
      if (entry.isDirectory()) {
        // Excluded and ignored folders are never entered.
        if (EXCLUDED_DIRECTORIES.has(entry.name)) { skip(`${relPath}/`, "excluded folder"); continue; }
        if (ignored(rules, relPath, true)) continue;
        await walk(join(dir, entry.name), rules, depth + 1);
        continue;
      }
      if (!entry.isFile()) { skip(relPath, "not a regular file"); continue; }
      if (ignored(rules, relPath, false)) continue;
      if (isSecretFileName(entry.name)) { skip(relPath, "likely secret file"); continue; }
      const size = (await lstat(join(dir, entry.name))).size;
      scanBytes += size;
      if (scanBytes > limits.maxScanBytes) refuse(`more than ${limits.maxScanBytes} bytes of files examined`);
      if (size > limits.maxFileBytes) { skip(relPath, `over the ${limits.maxFileBytes} byte file cap`); continue; }
      files.push({ path: relPath, bytes: size });
      bytes += size;
      if (files.length > limits.maxFiles) throw new Error(`The workspace has more than ${limits.maxFiles} uploadable files. Nothing was uploaded; scope the folder down.`);
      if (bytes > limits.maxTotalBytes) throw new Error(`The workspace is over the ${limits.maxTotalBytes} byte upload cap. Nothing was uploaded; scope the folder down.`);
    }
  }
  await walk(root, [], 0);
  return { root, files, skipped, skippedTotal, bytes };
}

export function renderHostedManifest(manifest: HostedWorkspaceManifest, provider: string): string {
  const lines = [`Files that would leave this machine for ${provider} (${manifest.files.length} files, ${manifest.bytes} bytes):`];
  for (const file of manifest.files) lines.push(`  upload  ${file.path}  ${file.bytes}`);
  for (const skip of manifest.skipped) lines.push(`  skip    ${skip.path}  (${skip.reason})`);
  if (manifest.skippedTotal > manifest.skipped.length) lines.push(`  ... and ${manifest.skippedTotal - manifest.skipped.length} more skipped entries (not listed)`);
  return lines.join("\n");
}
