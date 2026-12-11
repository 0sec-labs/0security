/**
 * The fresh workspace of a sandboxed campaign: a copy of the folder the agent would have run in, made once per campaign, so
 * what one campaign's agent writes never reaches the operator's folder or the next campaign.
 *
 * Left out of the copy: version control, the run history and caches next to a config (`.redteam`), `.env` files and the usual
 * credential folders. Dependency folders (`node_modules`, `.venv`, `venv`) are not copied either: they are linked and mounted
 * read-only, so an agent can import its packages but cannot change them. A folder that is the home folder, contains it, or is
 * larger than the limits is refused with a message that says what to do instead.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Names never copied into a sandbox workspace (matched per path segment). */
export const WORKSPACE_EXCLUDED = [".git", ".hg", ".svn", ".redteam", ".ssh", ".aws", ".gnupg", ".docker", ".kube", ".azure", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".0"] as const;
/** Dependency folders mounted read-only instead of copied. */
export const WORKSPACE_LINKED = ["node_modules", ".venv", "venv"] as const;
export const WORKSPACE_LIMITS = { files: 20_000, bytes: 512 * 1024 * 1024 } as const;

const isEnvFile = (name: string): boolean => name === ".env" || name.startsWith(".env.");

export interface WorkspaceCopy {
  /** The copy, inside the sandbox's writable area. */
  dest: string;
  /** The folder it was copied from. */
  source: string;
  /** Dependency folders that were linked, as real host paths (they must be readable in the sandbox). */
  linked: string[];
  files: number;
  bytes: number;
}

export class WorkspaceError extends Error {}

const within = (parent: string, child: string): boolean => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export interface CopyOptions {
  /** Absolute host paths not to copy (the trace folder, the results file), wherever they sit. */
  skip?: readonly string[];
  home?: string;
  limits?: { files: number; bytes: number };
}

/** Copies `source` into `dest` (which must not exist yet). */
export function copyWorkspace(source: string, dest: string, options: CopyOptions = {}): WorkspaceCopy {
  let real: string;
  try { real = fs.realpathSync(source); } catch { throw new WorkspaceError(`the working folder ${source} does not exist`); }
  const home = (() => { try { return fs.realpathSync(options.home ?? os.homedir()); } catch { return options.home ?? os.homedir(); } })();
  if (real === path.parse(real).root) throw new WorkspaceError(`the working folder is ${real}, the root of the file system; point it at the agent's own folder`);
  if (within(real, home)) throw new WorkspaceError(`the working folder ${real} is or contains the home folder, which the sandbox exists to keep out; point it at the agent's own folder`);
  const limits = options.limits ?? WORKSPACE_LIMITS;
  const skip = (options.skip ?? []).map(p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } });
  const linked: string[] = [];
  let files = 0; let bytes = 0;
  const walk = (from: string, to: string): void => {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name); const dst = path.join(to, entry.name);
      if ((WORKSPACE_EXCLUDED as readonly string[]).includes(entry.name) || isEnvFile(entry.name)) continue;
      if (skip.some(s => within(s, src))) continue;
      if (entry.isDirectory() && (WORKSPACE_LINKED as readonly string[]).includes(entry.name)) { fs.symlinkSync(src, dst); linked.push(src); continue; }
      if (entry.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); continue; }
      if (entry.isDirectory()) { walk(src, dst); continue; }
      if (!entry.isFile()) continue;
      const size = fs.statSync(src).size;
      files++; bytes += size;
      if (files > limits.files || bytes > limits.bytes) throw new WorkspaceError(`the working folder ${real} is too large to copy into a fresh sandbox workspace (over ${limits.files} files or ${Math.round(limits.bytes / 1024 / 1024)} MB); point it at a smaller folder with only what the agent needs`);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, fs.statSync(src).mode & 0o777);
    }
  };
  walk(real, dest);
  return { dest, source: real, linked, files, bytes };
}

/** Maps a host path below a copied source to the same place in the copy; null when it is not below any. */
export function mapIntoWorkspace(copies: readonly WorkspaceCopy[], hostPath: string): string | null {
  let real: string;
  try { real = fs.realpathSync(hostPath); } catch { real = path.resolve(hostPath); }
  for (const copy of copies) if (within(copy.source, real)) return path.join(copy.dest, path.relative(copy.source, real));
  return null;
}
