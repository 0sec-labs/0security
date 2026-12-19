// Larger files that several server replicas share (see docs/design/ha-server.md, Phase 6). A record in the shared
// database names a blob by key; the bytes live here. The filesystem store suits a volume every replica mounts
// (NFS, EFS, a ReadWriteMany claim), so no cloud dependency is needed. An object store can implement the same interface.
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export interface BlobStore {
  /** Writes the whole value under `key`, replacing any earlier one. A reader sees the old or the new value, never part of one. */
  put(key: string, data: string | Uint8Array): Promise<void>;
  /** The value, or null when no blob has that key. */
  get(key: string): Promise<Buffer | null>;
  /** Removes the blob. Removing a missing key is not an error. */
  delete(key: string): Promise<void>;
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

export class BlobKeyError extends Error { override readonly name = "BlobKeyError"; }

function checkKey(key: string): string {
  if (!KEY.test(key)) throw new BlobKeyError("A blob key is 1 to 200 letters, digits, '-' or '_' and starts with a letter or digit.");
  return key;
}

/**
 * Blobs as files in one directory. Writes go to a temporary file in the same directory, are flushed to disk and
 * then renamed over the target, so a crash leaves the old value or the new one. Files are readable by the owner only.
 */
export class FsBlobStore implements BlobStore {
  readonly #dir: string;
  #ready: Promise<unknown> | undefined;
  constructor(dir: string) { this.#dir = dir; }
  get directory(): string { return this.#dir; }
  #ensure(): Promise<unknown> { return this.#ready ??= mkdir(this.#dir, { recursive: true, mode: 0o700 }); }
  async put(key: string, data: string | Uint8Array): Promise<void> {
    const target = join(this.#dir, checkKey(key));
    await this.#ensure();
    const temp = join(this.#dir, `.${key}.${randomBytes(6).toString("hex")}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temp, { force: true });
      throw error;
    }
    await handle.close();
    try { await rename(temp, target); } catch (error) { await rm(temp, { force: true }); throw error; }
  }
  async get(key: string): Promise<Buffer | null> {
    try { return await readFile(join(this.#dir, checkKey(key))); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async delete(key: string): Promise<void> { await rm(join(this.#dir, checkKey(key)), { force: true }); }
}
