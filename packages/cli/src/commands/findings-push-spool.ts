/**
 * The spool of `0 findings push`: request bodies the server did not confirm, kept on disk so the next push re-sends them, and a short
 * ledger of the digests it did confirm, so an identical body is not sent twice. Files are private to the user (0600 in a 0700 folder),
 * hold labels and the body only, and never the key.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validLabels, type PushLabels } from "./findings-push-core.js";

export interface SpoolEntry { v: 1; digest: string; labels: PushLabels; createdAt: string; attempts: number; body: string }

export const SPOOL_LIMITS = { entries: 1000, bytes: 512 * 1024 * 1024, ledger: 2000, rejected: 100 } as const;
const DIGEST = /^[0-9a-f]{64}$/;

export class Spool {
  constructor(readonly dir: string) {}

  private ensure(): void { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); }
  private file(digest: string): string { return join(this.dir, `${digest}.json`); }
  private write(path: string, text: string): void {
    this.ensure();
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  }

  /** Spooled entries, oldest first. A file that is not a valid entry is moved to `rejected/` and skipped. */
  list(): SpoolEntry[] {
    if (!existsSync(this.dir)) return [];
    const entries: SpoolEntry[] = [];
    for (const name of readdirSync(this.dir)) {
      const digest = name.slice(0, -5);
      if (!name.endsWith(".json") || !DIGEST.test(digest)) continue;
      try {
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
