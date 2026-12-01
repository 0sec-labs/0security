import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export interface HostedWorkspaceCaps {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
}
export const DEFAULT_HOSTED_WORKSPACE_CAPS: Readonly<HostedWorkspaceCaps> = Object.freeze({ maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxFiles: 2000 });

export interface HostedWorkspaceEntry { path: string; bytes: number }
export interface HostedWorkspaceSkip { path: string; reason: string }
export interface HostedWorkspaceManifest { root: string; files: HostedWorkspaceEntry[]; skipped: HostedWorkspaceSkip[]; bytes: number }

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
  let bytes = 0;

  async function walk(dir: string, inherited: readonly IgnoreRule[]): Promise<void> {
    const rel = relative(root, dir).split(sep).join("/");
    let rules = inherited;
    try {
      const own = (await readFile(join(dir, ".gitignore"), "utf8")).split("\n").map(line => toRule(line, rel)).filter((r): r is IgnoreRule => r !== undefined);
      rules = [...inherited, ...own];
    } catch { /* no .gitignore here */ }
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { skipped.push({ path: relPath, reason: "symbolic link" }); continue; }
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRECTORIES.has(entry.name)) { skipped.push({ path: `${relPath}/`, reason: "excluded folder" }); continue; }
        if (ignored(rules, relPath, true)) continue;
        await walk(join(dir, entry.name), rules);
        continue;
      }
      if (!entry.isFile()) { skipped.push({ path: relPath, reason: "not a regular file" }); continue; }
      if (ignored(rules, relPath, false)) continue;
      if (isSecretFileName(entry.name)) { skipped.push({ path: relPath, reason: "likely secret file" }); continue; }
      const size = (await lstat(join(dir, entry.name))).size;
      if (size > limits.maxFileBytes) { skipped.push({ path: relPath, reason: `over the ${limits.maxFileBytes} byte file cap` }); continue; }
      files.push({ path: relPath, bytes: size });
      bytes += size;
      if (files.length > limits.maxFiles) throw new Error(`The workspace has more than ${limits.maxFiles} uploadable files. Nothing was uploaded; scope the folder down.`);
      if (bytes > limits.maxTotalBytes) throw new Error(`The workspace is over the ${limits.maxTotalBytes} byte upload cap. Nothing was uploaded; scope the folder down.`);
    }
  }
  await walk(root, []);
  return { root, files, skipped, bytes };
}

export function renderHostedManifest(manifest: HostedWorkspaceManifest, provider: string): string {
  const lines = [`Files that would leave this machine for ${provider} (${manifest.files.length} files, ${manifest.bytes} bytes):`];
  for (const file of manifest.files) lines.push(`  upload  ${file.path}  ${file.bytes}`);
  for (const skip of manifest.skipped) lines.push(`  skip    ${skip.path}  (${skip.reason})`);
  return lines.join("\n");
}
