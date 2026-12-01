// Whole-file writes that other 0 processes sharing one HOME can never see half done.
// Exported from the shared barrel for the CLI; web imports leaf modules and never this one.
import { closeSync, fsyncSync, linkSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";

function writeTemporary(path: string, data: string, mode: number): string {
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return temporary;
}

/** Replace `path` with `data`. A concurrent reader sees the old or the new content, never a prefix. */
export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  const temporary = writeTemporary(path, data, mode);
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

const NO_HARDLINK = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV", "EINVAL"]);

/**
 * Create `path` with `data` only if it does not exist, publishing it complete.
 * Returns false when another process created it first (its content is untouched).
 */
export function createFileOnce(path: string, data: string, mode = 0o600): boolean {
  const temporary = writeTemporary(path, data, mode);
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") return false;
    if (!NO_HARDLINK.has(code)) throw error;
    // No hard links here: exclusive create of the final name is the best that is left.
    try {
      const fd = openSync(path, "wx", mode);
      try { writeSync(fd, data); } finally { closeSync(fd); }
      return true;
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw inner;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}
