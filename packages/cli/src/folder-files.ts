/**
 * Reading and writing files that live at a fixed place inside a folder the operator points a command at (`.0/threat-model.md`,
 * `.0/overview.md`, `SECURITY.md`). A repository controls that folder, so any path component can be a link that leads somewhere
 * else on this machine. The check looks at every component below the folder root with lstat; the read and the write then open the
 * file without following a link and confirm that the opened file is the one the path names, so a swap after the check cannot
 * redirect them. A path the operator names with an option (`--output`) is written by writeOutputFile at the end of this file.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeSync, ftruncateSync } from "node:fs";
import { dirname, join, sep } from "node:path";

const code = (error: unknown): string | undefined => (error as { code?: string }).code;

/**
 * Why `rel` (a relative path, forward or native separators) inside `folder` must not be read or written, or undefined when it
 * is safe or does not exist yet: a component is a link, is not a regular folder (or, last, a regular file), or the real path
 * leaves the folder.
 */
export function folderPathProblem(folder: string, rel: string, leaf: "file" | "folder" = "file"): string | undefined {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  try {
    let root: string;
    try { root = realpathSync(folder); } catch (error) { if (code(error) === "ENOENT") return undefined; throw error; } // no folder, nothing to follow
    let path = folder;
    for (let i = 0; i < parts.length; i++) {
      path = join(path, parts[i]!);
      const label = parts.slice(0, i + 1).join("/");
      const last = i === parts.length - 1 && leaf === "file";
      let info;
      try { info = lstatSync(path); } catch (error) { if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined; throw error; }
      if (info.isSymbolicLink()) return `${label} is a symbolic link`;
      if (last ? !info.isFile() : !info.isDirectory()) return `${label} is not a regular ${last ? "file" : "folder"}`;
      const real = realpathSync(path);
      if (real !== root && !real.startsWith(root + sep)) return `${label} resolves outside the folder`;
    }
    return undefined;
  } catch { return `${rel.replace(/\\/g, "/")} could not be checked`; }
}

/** Test seam: runs between the path check and the open. */
export interface FolderFileHooks { afterCheck?: () => void; /** reads only: runs after the size check, before the read */ afterStat?: () => void }

/** True when the descriptor is the file the path names right now (same device and inode, not a link). */
function sameAsPath(fd: number, path: string): boolean {
  const opened = fstatSync(fd), named = lstatSync(path);
  return named.isFile() && opened.isFile() && opened.dev === named.dev && opened.ino === named.ino;
}

/** Thrown by readFolderFile when the file is larger than the cap the caller gave. */
export class FolderFileTooLargeError extends Error {
  constructor(readonly rel: string, readonly maxBytes: number) { super(`${rel} is larger than ${maxBytes} bytes`); }
}

/**
 * The text of a file inside the folder, or undefined when it is missing, unsafe or unreadable. Never follows a link. A file
 * larger than `maxBytes` throws FolderFileTooLargeError: the size is checked on the opened descriptor and at most
 * maxBytes + 1 bytes are read, so a file that grows or misreports its size cannot exceed the cap.
 */
export function readFolderFile(folder: string, rel: string, options: { maxBytes: number } & FolderFileHooks): string | undefined {
  const { maxBytes } = options;
  if (folderPathProblem(folder, rel) !== undefined) return undefined;
  options.afterCheck?.();
  const path = join(folder, rel);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!sameAsPath(fd, path) || folderPathProblem(folder, rel) !== undefined) return undefined;
    if (fstatSync(fd).size > maxBytes) throw new FolderFileTooLargeError(rel, maxBytes);
    options.afterStat?.();
    const buffer = Buffer.alloc(maxBytes + 1);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got > maxBytes) throw new FolderFileTooLargeError(rel, maxBytes);
    return buffer.subarray(0, got).toString("utf8");
  } catch (error) { if (error instanceof FolderFileTooLargeError) throw error; return undefined; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
}

/**
 * Writes a file inside the folder, creating its parent folders. Throws when the path is unsafe. The file is opened without
 * following a link and without truncating; only after the opened file is confirmed to be the one the path names, inside the
 * folder, is it emptied and written.
 */
export function writeFolderFile(folder: string, rel: string, text: string, mode = 0o600, hooks: FolderFileHooks = {}): void {
  const problem = folderPathProblem(folder, rel);
  if (problem !== undefined) throw new Error(`Refusing to write ${rel}: ${problem}.`);
  const path = join(folder, rel);
  mkdirSync(dirname(path), { recursive: true });
  const afterMkdir = dirname(rel) === "." ? undefined : folderPathProblem(folder, dirname(rel), "folder");
  if (afterMkdir !== undefined) throw new Error(`Refusing to write ${rel}: ${afterMkdir}.`);
  hooks.afterCheck?.();
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, mode);
  try {
    const again = folderPathProblem(folder, rel);
    if (again !== undefined || !sameAsPath(fd, path)) throw new Error(`Refusing to write ${rel}: ${again ?? "the path changed while it was opened"}.`);
    ftruncateSync(fd, 0);
    const buffer = Buffer.from(text, "utf8");
    let done = 0;
    while (done < buffer.length) done += writeSync(fd, buffer, done, buffer.length - done, done);
  } finally { closeSync(fd); }
}

/**
 * Writes a file the operator named with an option (`--output`). A link at the path is refused rather than followed, a new file is
 * created with `mode` (owner-only by default) and replaces any existing file by rename, so an old file's wider permissions do
 * not carry over. The text goes to a fresh sibling opened with O_EXCL and O_NOFOLLOW first, so a half-written report is never
 * visible at the path.
 */
export function writeOutputFile(path: string, text: string, mode = 0o600): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing to write ${path}: it is a symbolic link.`);
  } catch (error) { if (code(error) !== "ENOENT") throw error; }
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    const buffer = Buffer.from(text, "utf8");
    let done = 0;
    while (done < buffer.length) done += writeSync(fd, buffer, done, buffer.length - done);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(temporary); } catch { /* not created or renamed */ }
    throw error;
  }
}
