import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osecDB, repairOsecDatabase } from "./database.js";
import { STALE_LOCK_MS } from "./database-lifecycle.js";

const alive = () => undefined;
const esrch = () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); };

describe("repairOsecDatabase", () => {
  let dir: string;
  let db: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-repair-")); db = join(dir, "0.db"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const expectNoBackup = () => {
    expect(readdirSync(dir).some((name) => name.startsWith("0.db.corrupt-"))).toBe(false);
  };

  it("refuses a live lock owner without moving the database or its sidecars", () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix || "db");
    mkdirSync(`${db}.lock`); writeFileSync(join(`${db}.lock`, "pid"), "123");

    expect(() => repairOsecDatabase(db, { probe: alive })).toThrow(/Refusing to repair .*process 123 holds/);
    for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(readFileSync(db + suffix, "utf8")).toBe(suffix || "db");
    expect(readFileSync(join(`${db}.lock`, "pid"), "utf8")).toBe("123");
    expectNoBackup();
  });

  it("refuses a recent ownerless lock without moving anything", () => {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix || "db");
    mkdirSync(`${db}.lock`);
    const lockMtime = statSync(`${db}.lock`).mtimeMs;

    expect(() => repairOsecDatabase(db, { now: () => lockMtime + STALE_LOCK_MS - 1 })).toThrow(/Refusing to repair .*modified recently/);
    for (const suffix of ["", "-wal", "-shm", "-journal", ".lock"]) expect(existsSync(db + suffix)).toBe(true);
    expectNoBackup();
  });

  it("refuses a directory database path without moving anything", () => {
    mkdirSync(db); writeFileSync(join(db, "precious.txt"), "keep");
    for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix);
    mkdirSync(`${db}.lock`);

    expect(() => repairOsecDatabase(db)).toThrow(/Refusing to repair .*not a regular file/);
    expect(readFileSync(join(db, "precious.txt"), "utf8")).toBe("keep");
    for (const suffix of ["-wal", "-shm", "-journal", ".lock"]) expect(existsSync(db + suffix)).toBe(true);
    expectNoBackup();
  });

  it("repairs with a dead lock owner and preserves the journal in the backup", () => {
    const original = new osecDB(db); original.close();
    writeFileSync(`${db}-wal`, "wal"); writeFileSync(`${db}-shm`, "shm"); writeFileSync(`${db}-journal`, "rollback");
    mkdirSync(`${db}.lock`); writeFileSync(join(`${db}.lock`, "pid"), "424242");

    const result = repairOsecDatabase(db, { probe: esrch });

    expect(result.path).toBe(db);
    expect(result.backupPath).toMatch(/\.corrupt-/);
    expect(existsSync(db)).toBe(true);
    const backup = result.backupPath!;
    expect(existsSync(backup)).toBe(true);
    expect(readFileSync(`${backup}-wal`, "utf8")).toBe("wal");
    expect(readFileSync(`${backup}-shm`, "utf8")).toBe("shm");
    expect(readFileSync(`${backup}-journal`, "utf8")).toBe("rollback");
  });
});
