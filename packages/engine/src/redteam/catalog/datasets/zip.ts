/**
 * A minimal read-only ZIP reader for pinned dataset archives (VLGuard's test.zip). It reads the end of central directory record (zip64
 * when a count, size or offset overflows), the central directory, and one entry at a time: stored or deflated (node:zlib inflateRaw),
 * under a byte cap, checked against its size and CRC-32. Encrypted entries, other methods and multi-disk archives are refused. Entry
 * names are only looked up, never used as paths: nothing is written by name. Open only an archive whose pin was already checked.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";

export const ZIP_LIMITS = { entries: 200_000, centralDirectoryBytes: 64 * 1024 * 1024 } as const;

export interface ZipEntry { name: string; method: number; flags: number; crc: number; compressedSize: number; size: number; offset: number }
export interface ZipArchive {
  /** File entries by name (directories left out; the first of a duplicated name wins). */
  entries: ReadonlyMap<string, ZipEntry>;
  /** The entry's bytes. Throws a ZipError: `too-large` above maxBytes, `unsupported` for encryption or another method, `invalid` otherwise. */
  read(entry: ZipEntry, maxBytes: number): Buffer;
  close(): void;
}
export class ZipError extends Error {
  constructor(readonly code: "invalid" | "unsupported" | "too-large", message: string) { super(`zip: ${message}`); this.name = "ZipError"; }
}

const EOCD = 0x06054b50, ZIP64_LOCATOR = 0x07064b50, ZIP64_EOCD = 0x06064b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const invalid = (message: string): never => { throw new ZipError("invalid", message); };

function readAt(fd: number, position: number, length: number): Buffer {
  const out = Buffer.alloc(length); let done = 0;
  while (done < length) {
    const n = readSync(fd, out, done, length - done, position + done);
    if (n <= 0) return invalid("unexpected end of file");
    done += n;
  }
  return out;
}
function u64(buf: Buffer, at: number): number {
  const value = buf.readBigUInt64LE(at);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? invalid("a 64-bit field is out of range") : Number(value);
}

/** Opens the archive at `path` and reads its central directory. */
export function openZip(path: string): ZipArchive {
  const fd = openSync(path, "r");
  try {
    const fileSize = fstatSync(fd).size;
    if (fileSize < 22) invalid("too short to be a zip file");
    const tailLength = Math.min(fileSize, 22 + 0xffff);
    const tail = readAt(fd, fileSize - tailLength, tailLength);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) { at = i; break; }
    if (at < 0) invalid("no end of central directory record");
    const eocdPosition = fileSize - tailLength + at;
    let disk = tail.readUInt16LE(at + 4), cdDisk = tail.readUInt16LE(at + 6), count = tail.readUInt16LE(at + 10);
    let cdSize = tail.readUInt32LE(at + 12), cdOffset = tail.readUInt32LE(at + 16), cdEnd = eocdPosition;
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocdPosition < 20) invalid("zip64 locator missing");
      const locator = readAt(fd, eocdPosition - 20, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR) invalid("zip64 locator missing");
      const z64 = u64(locator, 8);
      if (z64 + 56 > eocdPosition - 20) invalid("zip64 record out of range");
      const record = readAt(fd, z64, 56);
      if (record.readUInt32LE(0) !== ZIP64_EOCD) invalid("zip64 record missing");
      disk = record.readUInt32LE(16); cdDisk = record.readUInt32LE(20);
      count = u64(record, 32); cdSize = u64(record, 40); cdOffset = u64(record, 48); cdEnd = z64;
    }
    if (disk !== 0 || cdDisk !== 0) throw new ZipError("unsupported", "multi-disk archives are not supported");
    if (count > ZIP_LIMITS.entries) invalid(`more than ${ZIP_LIMITS.entries} entries`);
    if (cdSize > ZIP_LIMITS.centralDirectoryBytes) invalid(`central directory larger than ${ZIP_LIMITS.centralDirectoryBytes} bytes`);
    if (cdOffset + cdSize > cdEnd) invalid("central directory out of range");
    const cd = readAt(fd, cdOffset, cdSize);
    const entries = new Map<string, ZipEntry>();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL) invalid("bad central directory entry");
      const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10), crc = cd.readUInt32LE(p + 16);
      let compressedSize = cd.readUInt32LE(p + 20), size = cd.readUInt32LE(p + 24), offset = cd.readUInt32LE(p + 42);
      const nameLength = cd.readUInt16LE(p + 28), extraLength = cd.readUInt16LE(p + 30), commentLength = cd.readUInt16LE(p + 32);
      const end = p + 46 + nameLength + extraLength + commentLength;
      if (end > cd.length) invalid("bad central directory entry");
      const raw = cd.subarray(p + 46, p + 46 + nameLength);
      const name = raw.toString(flags & 0x800 ? "utf8" : "latin1");
      // zip64 extra field: the 8-byte values for the 32-bit fields that overflowed, in this order.
      for (let x = p + 46 + nameLength; x + 4 <= p + 46 + nameLength + extraLength;) {
        const id = cd.readUInt16LE(x), length = cd.readUInt16LE(x + 2);
        if (x + 4 + length > p + 46 + nameLength + extraLength) invalid("bad extra field");
        if (id === 0x0001) {
          let y = x + 4; const take = (): number => (y + 8 <= x + 4 + length ? (y += 8, u64(cd, y - 8)) : invalid("short zip64 extra field"));
          if (size === 0xffffffff) size = take();
          if (compressedSize === 0xffffffff) compressedSize = take();
          if (offset === 0xffffffff) offset = take();
        }
        x += 4 + length;
      }
      if (!name.endsWith("/") && !entries.has(name)) entries.set(name, { name, method, flags, crc, compressedSize, size, offset });
      p = end;
    }
    let open = true;
    return {
      entries,
      read(entry, maxBytes) {
        if (!open) return invalid("archive closed");
        if (entry.flags & 0x1) throw new ZipError("unsupported", `${entry.name.slice(0, 120)} is encrypted`);
        if (entry.method !== 0 && entry.method !== 8) throw new ZipError("unsupported", `${entry.name.slice(0, 120)} uses compression method ${entry.method}`);
        if (entry.size > maxBytes) throw new ZipError("too-large", `${entry.name.slice(0, 120)} is larger than ${maxBytes} bytes`);
        // Deflate can grow incompressible data slightly; anything far beyond that is not a real entry.
        if (entry.compressedSize > maxBytes + (maxBytes >> 6) + 1024) throw new ZipError("too-large", `${entry.name.slice(0, 120)} is larger than ${maxBytes} bytes compressed`);
        if (entry.offset + 30 > cdOffset) invalid("entry out of range");
        const local = readAt(fd, entry.offset, 30);
        if (local.readUInt32LE(0) !== LOCAL) invalid("bad local header");
        const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (start + entry.compressedSize > cdOffset) invalid("entry data out of range");
        const raw = readAt(fd, start, entry.compressedSize);
        let data: Buffer;
        if (entry.method === 0) data = raw;
        else {
          try { data = inflateRawSync(raw, { maxOutputLength: Math.max(1, maxBytes) }); }
          catch (error) { throw error instanceof RangeError || (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? new ZipError("too-large", `${entry.name.slice(0, 120)} inflates past ${maxBytes} bytes`) : new ZipError("invalid", `${entry.name.slice(0, 120)} is not valid deflate data`); }
        }
        if (data.length !== entry.size) invalid(`${entry.name.slice(0, 120)} has the wrong size`);
        if ((crc32(data) >>> 0) !== entry.crc) invalid(`${entry.name.slice(0, 120)} fails its CRC-32`);
        return data;
      },
      close() { if (open) { open = false; closeSync(fd); } },
    };
  } catch (error) { closeSync(fd); throw error; }
}
