import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { LOCKFILES } from "@0/engine";
import { readInventory, type InventoryKind, type InventoryReport } from "@0/engine/shared";
import { redact } from "../commands/redteam-run.js";
import { WebRequestError } from "./dashboard-http.js";
import { clip } from "./redteam-store.js";

const MAX_BYTES = 20 * 1024 * 1024;

// Only known leaf names at the workspace root. Never follow links or read devices.
async function readSource(root: string, name: string, remaining: number) {
  const path = join(root, name);
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new WebRequestError(`Expected a regular project file at ${name}.`, 422);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.ino !== stat.ino || info.dev !== stat.dev) throw new WebRequestError("Project file changed. Refresh to try again.", 409);
      if (info.size > remaining) throw new WebRequestError("Project inventory sources exceed 20 MB.", 413);
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < info.size) {
        const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset);
        if (!bytesRead) throw new WebRequestError("Project file changed. Refresh to try again.", 409);
        offset += bytesRead;
      }
      return { text: bytes.toString("utf8"), size: info.size, modified: info.mtime.toISOString() };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof WebRequestError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new WebRequestError(`Cannot read ${name}.`, 422);
  }
}

const clean = (value: string) => redact(clip(value, 512), "");
function filtered(report: InventoryReport): InventoryReport {
  return { ...report, rows: report.rows.map(row => ({
    name: clean(row.name), type: clean(row.type), detail: clean(row.detail),
  })) };
}

export async function projectInventory(folder: string, kind: InventoryKind): Promise<InventoryReport | null> {
  const root = await realpath(folder);
  const name = kind === "crypto" ? "cbom.cdx.json" : "sbom.cdx.json";
  const file = await readSource(root, name, MAX_BYTES);
  if (file) {
    try {
      return filtered({ name, modified: file.modified, rows: readInventory(JSON.parse(file.text), kind) });
    } catch {
      throw new WebRequestError(`Cannot read ${name} as CycloneDX JSON.`, 422);
    }
  }
  if (kind === "crypto") return null;

  // Parse root lockfiles in memory. No build tools, directory traversal or registry lookups.
  const rows: InventoryReport["rows"] = [];
  let remaining = MAX_BYTES;
  const sources: string[] = [];
  let modified = "";
  for (const lock of LOCKFILES) {
    const source = await readSource(root, lock.file, remaining);
    if (!source) continue;
    remaining -= source.size;
    sources.push(lock.file);
    if (source.modified > modified) modified = source.modified;
    try {
      for (const component of lock.parse(source.text)) {
        rows.push({ name: component.name, type: component.version, detail: component.licenses?.join(", ") ?? "" });
      }
    } catch {
      throw new WebRequestError(`Cannot parse ${lock.file}.`, 422);
    }
  }
  if (!sources.length) return null;
  if (!rows.length) throw new WebRequestError("No resolved packages found in root lockfiles. Generate an SBOM for the full project.", 422);
  return filtered({ name: sources.join(", "), modified, rows });
}
