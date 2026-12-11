/**
 * The spool of `0 findings push`: request bodies the server did not confirm, kept on disk so the next push re-sends them, and a short
 * ledger of the digests it did confirm, so an identical body is not sent twice. Files are private to the user (0600 in a 0700 folder),
 * hold labels and the body only, and never the key.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PushConfigError, validLabels, type PushLabels } from "./findings-push-core.js";

export interface SpoolEntry { v: 1; digest: string; labels: PushLabels; createdAt: string; attempts: number; body: string }

export const SPOOL_LIMITS = { entries: 1000, bytes: 512 * 1024 * 1024, ledger: 2000, rejected: 100 } as const;
const DIGEST = /^[0-9a-f]{64}$/;

export class Spool {
  constructor(readonly dir: string) {}

  /** Make the folder if needed, and refuse one another user could write to or a link: files in it are read back and sent to the server. Windows reports no group or world permission bits, so only the type and owner checks apply there. */
  private ensure(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.dir);
    const owner = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isDirectory() || (owner !== undefined && info.uid !== owner) || (process.platform !== "win32" && (info.mode & 0o022) !== 0)) {
      throw new PushConfigError("The spool folder must be a real folder that only you can write to (not a link, not owned by someone else, not group- or world-writable).");
    }
  }
  private file(digest: string): string { return join(this.dir, `${digest}.json`); }
  private write(path: string, text: string): void {
    this.ensure();
    // A name nobody can guess, created exclusively, so a planted file or link at that name is an error and never followed.
    const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    const fd = openSync(temporary, "wx", 0o600);
    try { writeSync(fd, text); } finally { closeSync(fd); }
    renameSync(temporary, path);
  }

  /** Spooled entries, oldest first. A file that is not a valid entry is moved to `rejected/` and skipped. */
  list(): SpoolEntry[] {
    if (!existsSync(this.dir)) return [];
    this.ensure();
    const entries: SpoolEntry[] = [];
    for (const name of readdirSync(this.dir)) {
      const digest = name.slice(0, -5);
      if (!name.endsWith(".json") || !DIGEST.test(digest)) continue;
      try {
        if (!lstatSync(this.file(digest)).isFile()) throw new Error("not a file");
        const parsed = JSON.parse(readFileSync(this.file(digest), "utf8")) as Partial<SpoolEntry>;
        if (parsed.v !== 1 || parsed.digest !== digest || typeof parsed.body !== "string" || typeof parsed.createdAt !== "string" || !validLabels(parsed.labels)) throw new Error("invalid");
        entries.push({ v: 1, digest, labels: parsed.labels, createdAt: parsed.createdAt, attempts: Number(parsed.attempts) || 0, body: parsed.body });
      } catch { this.reject(digest); }
    }
    return entries.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.digest < b.digest ? -1 : 1));
  }

  /** False when the spool is full; the caller reports the batch as lost. */
  add(entry: SpoolEntry): boolean {
    const path = this.file(entry.digest);
    if (existsSync(path)) { this.write(path, JSON.stringify(entry)); return true; }
    const names = existsSync(this.dir) ? readdirSync(this.dir).filter(name => name.endsWith(".json") && DIGEST.test(name.slice(0, -5))) : [];
    const total = names.reduce((sum, name) => { try { return sum + statSync(join(this.dir, name)).size; } catch { return sum; } }, 0);
    if (names.length >= SPOOL_LIMITS.entries || total + entry.body.length > SPOOL_LIMITS.bytes) return false;
    this.write(path, JSON.stringify(entry));
    return true;
  }

  remove(digest: string): void { rmSync(this.file(digest), { force: true }); }

  /** Keep a body the server will never accept for inspection, outside the replay path. */
  reject(digest: string): void {
    const target = join(this.dir, "rejected");
    try {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      if (existsSync(this.file(digest))) renameSync(this.file(digest), join(target, `${digest}.json`));
      const kept = readdirSync(target).filter(name => name.endsWith(".json")).map(name => ({ name, at: statSync(join(target, name)).mtimeMs })).sort((a, b) => b.at - a.at);
      for (const old of kept.slice(SPOOL_LIMITS.rejected)) rmSync(join(target, old.name), { force: true });
    } catch { rmSync(this.file(digest), { force: true }); }
  }

  private ledger(): string[] {
    try {
      if (!lstatSync(join(this.dir, "ledger.json")).isFile()) return [];
      const parsed = JSON.parse(readFileSync(join(this.dir, "ledger.json"), "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string" && DIGEST.test(value)) : [];
    } catch { return []; }
  }
  delivered(digest: string): boolean { return this.ledger().includes(digest); }
  markDelivered(digest: string): void {
    const kept = this.ledger().filter(value => value !== digest);
    kept.push(digest);
    this.write(join(this.dir, "ledger.json"), JSON.stringify(kept.slice(-SPOOL_LIMITS.ledger)));
    try { chmodSync(this.dir, 0o700); } catch { /* A folder the user does not own keeps its mode. */ }
  }
}
