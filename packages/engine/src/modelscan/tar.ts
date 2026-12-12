/**
 * A tar reader with limits: ustar, GNU (long names and links, base-256 sizes) and pax headers. Like the zip reader it
 * only lists entries and where their data sits. Nothing is extracted, so a name such as `../../x` or a link to
 * `/etc/passwd` is reported, never followed.
 */
import { posix } from "node:path";
import { readExact, ScanError, type Backing } from "./reader.js";

export type TarEntryType = "file" | "directory" | "symlink" | "hardlink" | "other";
export interface TarEntry {
  name: string;
  type: TarEntryType;
  /** The link target for symbolic and hard links, empty otherwise. */
  linkName: string;
  size: number;
  dataOffset: number;
}
export interface TarListing {
  entries: TarEntry[];
  warnings: string[];
  /** True when the archive ended early, a header was damaged, or the entry limit was reached. */
  truncated: boolean;
}
export interface TarLimits { maxEntries: number; maxNameBytes: number; maxExtendedHeaderBytes: number }
export const DEFAULT_TAR_LIMITS: TarLimits = { maxEntries: 10_000, maxNameBytes: 4096, maxExtendedHeaderBytes: 1024 * 1024 };

const BLOCK = 512;

/** A NUL-terminated text field. */
function field(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.toString("utf8", 0, end < 0 ? slice.length : end);
}

/** An octal number field, or the GNU base-256 form (high bit set). Undefined when it is neither. */
function number(block: Buffer, start: number, length: number): number | undefined {
  const first = block[start]!;
  if (first & 0x80) {
    if (first & 0x40) return undefined; // negative
    let value = BigInt(first & 0x3f);
    for (let index = 1; index < length; index++) value = value * 256n + BigInt(block[start + index]!);
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(value);
  }
  const raw = block.toString("latin1", start, start + length).replace(/[\0 ]+$/, "").replace(/^ +/, "");
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) return undefined;
  const value = parseInt(raw, 8);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** True when a 512-byte block is a tar header: its checksum (unsigned or the old signed form) matches. */
export function isTarHeader(block: Buffer): boolean {
  if (block.length < BLOCK) return false;
  if (block.subarray(148, 156).every(byte => byte === 0)) return false;
  const stored = number(block, 148, 8);
  if (stored === undefined) return false;
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < BLOCK; index++) {
    const value = index >= 148 && index < 156 ? 0x20 : block[index]!;
    unsigned += value;
    signed += value > 127 ? value - 256 : value;
  }
  return stored === unsigned || stored === signed;
}

/** pax extended header records: `<length> <key>=<value>\n`. Malformed records end the parse. */
function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0 || space - at > 20) break;
    const length = Number(data.toString("latin1", at, space));
    if (!Number.isSafeInteger(length) || length <= space - at || at + length > data.length) break;
    const record = data.toString("utf8", space + 1, at + length).replace(/\n$/, "");
    const equals = record.indexOf("=");
    if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return out;
}

const TYPES: Record<string, TarEntryType> = { "0": "file", "\0": "file", "7": "file", "5": "directory", "2": "symlink", "1": "hardlink" };

export function listTar(backing: Backing, overrides: Partial<TarLimits> = {}): TarListing {
  const limits = { ...DEFAULT_TAR_LIMITS, ...overrides };
  const entries: TarEntry[] = [];
  const warnings: string[] = [];
  let truncated = false;
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: Record<string, string> = {};
  let at = 0;
  while (at + BLOCK <= backing.size) {
    const block = readExact(backing, at, BLOCK);
    if (block.every(byte => byte === 0)) break; // end-of-archive marker
    if (!isTarHeader(block)) {
      if (at === 0) throw new ScanError("malformed", "not a tar header", 0);
      warnings.push(`bad tar header at byte ${at}; the rest of the archive was not read`);
      truncated = true;
      break;
    }
    const flag = String.fromCharCode(block[156]!);
    let size = number(block, 124, 12);
    if (size === undefined) { warnings.push(`unreadable size in the tar header at byte ${at}; the rest of the archive was not read`); truncated = true; break; }
    const extended = flag === "L" || flag === "K" || flag === "x" || flag === "g";
    if (!extended && pax.size !== undefined && /^\d{1,16}$/.test(pax.size) && Number.isSafeInteger(Number(pax.size))) size = Number(pax.size);
    const dataOffset = at + BLOCK;
    if (dataOffset + size > backing.size) { warnings.push(`the tar entry at byte ${at} runs past the end of the archive`); truncated = true; break; }
    const next = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    if (extended) {
      if (size > limits.maxExtendedHeaderBytes) warnings.push(`an extended tar header of ${size} bytes is over the limit and was skipped`);
      else {
        const data = readExact(backing, dataOffset, size);
        if (flag === "L") longName = field(data, 0, data.length);
        else if (flag === "K") longLink = field(data, 0, data.length);
        else if (flag === "x") pax = parsePax(data);
      }
      at = next;
      continue;
    }
    if (entries.length >= limits.maxEntries) { warnings.push(`archive has more than ${limits.maxEntries} entries; only the first ${limits.maxEntries} were read`); truncated = true; break; }
    const ustar = block.toString("latin1", 257, 263) === "ustar\0";
    const prefix = ustar ? field(block, 345, 155) : "";
    const shortName = field(block, 0, 100);
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
    const linkName = pax.linkpath ?? longLink ?? field(block, 157, 100);
    longName = undefined;
    longLink = undefined;
    pax = {};
    at = next;
    if (Buffer.byteLength(name) > limits.maxNameBytes) { warnings.push(`a tar entry name is ${Buffer.byteLength(name)} bytes long; skipped`); continue; }
    entries.push({ name, type: TYPES[flag] ?? "other", linkName, size, dataOffset });
  }
  return { entries, warnings, truncated };
}

/**
 * True when a link stored in an archive would point outside the folder it is extracted into. A symbolic link is
 * resolved from the folder of its own member; a hard link names another member from the archive root.
 */
export function linkEscapes(member: string, target: string, kind: "symlink" | "hardlink"): boolean {
  if (!target) return false;
  const normalTarget = target.replace(/\\/g, "/");
  if (normalTarget.startsWith("/") || /^[A-Za-z]:/.test(normalTarget) || normalTarget.includes("\0")) return true;
  const folder = kind === "hardlink" ? "" : posix.dirname(member.replace(/\\/g, "/"));
  const resolved = posix.normalize(posix.join(folder === "." ? "" : folder, normalTarget));
  return resolved === ".." || resolved.startsWith("../");
}
