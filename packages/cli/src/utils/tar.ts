/**
 * Minimal ustar writer for `0 logs export`: regular files only, flat names,
 * gzip-compressed with node:zlib. No dependency.
 *
 * Entry names are plain file names chosen by the caller (no directories, no
 * `..`), so the archive cannot write outside the folder it is unpacked into.
 */
import { gzipSync } from "node:zlib";

export interface TarEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly modified?: Date;
}

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(entry: TarEntry): Buffer {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(entry.name) || entry.name === "." || entry.name === "..") {
    throw new Error(`Archive entry name not allowed: ${JSON.stringify(entry.name)}`);
  }
  const block = Buffer.alloc(BLOCK, 0);
  block.write(entry.name, 0, 100, "utf8");
  block.write(octal(0o600, 8), 100, 8, "ascii");
  block.write(octal(0, 8), 108, 8, "ascii");
  block.write(octal(0, 8), 116, 8, "ascii");
  block.write(octal(entry.data.length, 12), 124, 12, "ascii");
  block.write(octal(Math.floor((entry.modified ?? new Date(0)).getTime() / 1000), 12), 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii"); // checksum placeholder: spaces
  block.write("0", 156, 1, "ascii"); // regular file
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return block;
}

/** A tar archive of `entries`, uncompressed. */
export function tarArchive(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(header(entry), entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

/** A `.tar.gz` of `entries`. */
export function tarGzArchive(entries: readonly TarEntry[]): Buffer {
  return gzipSync(tarArchive(entries));
}
