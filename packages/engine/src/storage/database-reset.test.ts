import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, lutimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetOsecDatabase } from "./database-lifecycle.js";

const alive = () => undefined;
const esrch = () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); };
const eperm = () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); };

describe("resetOsecDatabase", () => {
  let dir: string;
  let db: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-reset-")); db = join(dir, "0.db"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const age = (p: string, ms: number) => { const t = new Date(Date.now() - ms); utimesSync(p, t, t); };

  it("removes the database and sidecars, including an old lock directory", () => {
    for (const s of ["", "-wal", "-shm", "-journal"]) writeFileSync(db + s, "x");
    mkdirSync(`${db}.lock`);
    age(`${db}.lock`, 10 * 60_000);
    expect(resetOsecDatabase(db, { probe: esrch })).toBe(db);
    for (const s of ["", "-wal", "-shm", "-journal", ".lock", ".repair.lock"]) expect(existsSync(db + s)).toBe(false);
  });

  it("refuses to delete anything when a live session is registered, and names only that session", () => {
    writeFileSync(db, "x"); writeFileSync(`${db}-journal`, "j");
    writeFileSync(`${db}.owner.123`, JSON.stringify({ pid: 123, startTime: "t", token: "a" }));
    expect(() => resetOsecDatabase(db, { probe: alive, startTime: () => "t" })).toThrow(/process 123 has the database open/);
    expect(existsSync(db)).toBe(true);
    expect(existsSync(`${db}-journal`)).toBe(true);
    expect(existsSync(`${db}.repair.lock`)).toBe(false);
  });

  it("treats EPERM as alive and ESRCH as dead for a registered session", () => {
    writeFileSync(db, "x");
    writeFileSync(`${db}.owner.321`, JSON.stringify({ pid: 321, startTime: null, token: "a" }));
    expect(() => resetOsecDatabase(db, { probe: eperm })).toThrow(/process 321 has the database open/);
    expect(existsSync(db)).toBe(true);
    resetOsecDatabase(db, { probe: esrch });
    expect(existsSync(db)).toBe(false);
    expect(existsSync(`${db}.owner.321`)).toBe(false);
  });

  it("an unregistered VFS lock never produces a claim about a process: recent is kept, old is removed", () => {
    writeFileSync(db, "x"); writeFileSync(`${db}-journal`, "j"); mkdirSync(`${db}.lock`);
    expect(() => resetOsecDatabase(db)).toThrow(/does not register itself/);
    expect(existsSync(`${db}-journal`)).toBe(true);
    age(`${db}.lock`, 10 * 60_000);
    resetOsecDatabase(db);
    expect(existsSync(`${db}.lock`)).toBe(false);
    expect(existsSync(`${db}-journal`)).toBe(false);
  });

  it("removes -journal when no session is registered and no lock exists", () => {
    writeFileSync(db, "x"); writeFileSync(`${db}-journal`, "j");
    resetOsecDatabase(db);
    expect(existsSync(`${db}-journal`)).toBe(false);
  });

  it("refuses a directory database path and keeps its contents", () => {
    mkdirSync(db); writeFileSync(join(db, "precious.txt"), "keep");
    expect(() => resetOsecDatabase(db)).toThrow(/not a regular file/);
    expect(readFileSync(join(db, "precious.txt"), "utf8")).toBe("keep");
  });

  it("does not follow symlinks: removes the link, keeps the target", () => {
    const target = join(dir, "target"); mkdirSync(target); writeFileSync(join(target, "f"), "keep");
    const outside = join(dir, "outside.db"); writeFileSync(outside, "keep");
    symlinkSync(outside, db);
    symlinkSync(target, `${db}.lock`);
    const old = new Date(Date.now() - 10 * 60_000);
    lutimesSync(`${db}.lock`, old, old);
    resetOsecDatabase(db, { probe: esrch });
    expect(existsSync(db)).toBe(false);
    expect(existsSync(`${db}.lock`)).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(readFileSync(join(target, "f"), "utf8")).toBe("keep");
  });

  it("does not recurse into a directory named like a sidecar other than .lock", () => {
    writeFileSync(db, "x"); mkdirSync(`${db}-wal`); writeFileSync(join(`${db}-wal`, "f"), "keep");
    expect(() => resetOsecDatabase(db)).toThrow();
    expect(existsSync(join(`${db}-wal`, "f"))).toBe(true);
  });
});
