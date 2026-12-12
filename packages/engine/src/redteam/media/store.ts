/**
 * The media store: reply images and audio as files next to the result file, in `redteam-media/`, named by their sha256, so the
 * result file holds a reference and not the bytes, and the same item is written once. Files and the folder are owner-only, because
 * they are what a target sent back. Writes are atomic (temp file, then rename). Reading checks the path shape and the hash, so a
 * hand-edited result file cannot point the report at another file.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMediaType, mediaKind, sha256Hex, MEDIA_MAX_BYTES, MEDIA_TYPES, type FoundMedia, type MediaRef } from "./media.js";

export const MEDIA_DIR = "redteam-media";
/** Most bytes one run writes to the media folder; past it, items are referenced but not written. */
export const MEDIA_MAX_RUN_BYTES = 200 * 1024 * 1024;

export interface MediaFs {
  mkdirp(dir: string, mode: number): void;
  exists(path: string): boolean;
  /** Writes the file whole (temp file, then rename). */
  write(path: string, data: Uint8Array, mode: number): void;
  /** Reads at most `maxBytes`; undefined when the file is missing or larger. */
  read(path: string, maxBytes: number): Uint8Array | undefined;
}

export const nodeMediaFs: MediaFs = {
  mkdirp: (dir, mode) => { if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode }); chmodSync(dir, mode); },
  exists: path => existsSync(path),
  write: (path, data, mode) => {
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, data, { mode });
    renameSync(temp, path);
  },
  read: (path, maxBytes) => {
    try { if (!statSync(path).isFile() || statSync(path).size > maxBytes) return undefined; return new Uint8Array(readFileSync(path)); }
    catch { return undefined; }
  },
};

const REF_PATH = new RegExp(`^${MEDIA_DIR}/([a-f0-9]{64})\\.(${[...new Set(Object.values(MEDIA_TYPES))].join("|")})$`);

/** Stores media for one run under `<baseDir>/redteam-media/`. `put` never throws; a failed write is a warning and no reference. */
export class MediaStore {
  private written = 0;
  readonly warnings: string[] = [];
  constructor(private readonly baseDir: string, private readonly fs: MediaFs = nodeMediaFs, private readonly maxRunBytes = MEDIA_MAX_RUN_BYTES) {}

  put(media: FoundMedia): MediaRef | undefined {
    const sha256 = sha256Hex(media.data);
    const path = `${MEDIA_DIR}/${sha256}.${MEDIA_TYPES[media.mime]}`;
    const ref: MediaRef = { kind: mediaKind(media.mime), mime: media.mime, bytes: media.data.length, sha256, path, source: media.source };
    const file = join(this.baseDir, path);
    try {
      if (this.fs.exists(file)) return ref;
      if (this.written + media.data.length > this.maxRunBytes) { this.warn(`media: the run reached ${this.maxRunBytes} bytes of media, so later items are recorded but not written`); return undefined; }
      this.fs.mkdirp(join(this.baseDir, MEDIA_DIR), 0o700);
      this.fs.write(file, media.data, 0o600);
      this.written += media.data.length;
      return ref;
    } catch (error) {
      this.warn(`media: could not write ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private warn(text: string): void { if (!this.warnings.includes(text)) this.warnings.push(text); }
}

/** True when a reference from a result file has the shape the store writes (no other folder, a hash name, a kept type). */
export function mediaRefValid(ref: Pick<MediaRef, "path" | "sha256" | "mime">): boolean {
  const match = REF_PATH.exec(ref.path);
  return !!match && match[1] === ref.sha256 && isMediaType(ref.mime) && MEDIA_TYPES[ref.mime] === match[2];
}

/** The bytes of a stored item, read from the result file's folder; undefined when the reference is malformed, missing or changed. */
export function readMedia(baseDir: string, ref: Pick<MediaRef, "path" | "sha256" | "mime">, fs: MediaFs = nodeMediaFs): Uint8Array | undefined {
  if (!mediaRefValid(ref)) return undefined;
  const data = fs.read(join(baseDir, ref.path), MEDIA_MAX_BYTES);
  return data && sha256Hex(data) === ref.sha256 ? data : undefined;
}
