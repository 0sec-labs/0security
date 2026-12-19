import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createShimmedDatabase } from "./wasm-shim.js";
import { FileCollaborationRoomStore } from "./collaboration-store.js";
import { FileFindingsAccessKeyStore } from "./findings-access-store.js";
import {
  DEFAULT_STALE_LOCK_MS, MIN_STALE_LOCK_MS, STALE_LOCK_ENV, holderPath, recoverStaleDatabaseLock, staleLockThresholdMs,
} from "./stale-lock.js";
import { _resetDiagnosticsForTests, subscribeDiagnostics, type DiagnosticEvent } from "../diagnostics/channel.js";

const child = resolve(import.meta.dirname, "__fixtures__/stale-lock-child.ts");
const pkgDir = resolve(import.meta.dirname, "../..");

function startHolder(path: string, dir: string, mode = "write"): Promise<ChildProcess> {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, ["--import", "tsx", child, path, mode], { env: { PATH: process.env["PATH"] ?? "", HOME: dir }, cwd: pkgDir });
    let err = "";
    p.stderr.on("data", d => { err += d; });
    p.stdout.on("data", d => { if (String(d).includes("locked")) done(p); });
    p.on("exit", code => fail(new Error(`holder exited early (${code}): ${err}`)));
  });
}
const killAndWait = (p: ChildProcess) => new Promise<void>(done => {
  p.removeAllListeners("exit");
  if (p.exitCode !== null || p.signalCode !== null) return done();
  p.once("exit", () => done());
  p.kill("SIGKILL");
});
const backdate = (path: string, ms: number) => { const t = new Date(Date.now() - ms); utimesSync(path, t, t); };
const deadPid = () => 2 ** 22 + 12345;
const probeDead = (pid: number) => { if (pid === deadPid()) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); };

describe("stale database lock recovery", () => {
  let dir: string;
  let db: string;
  let events: DiagnosticEvent[];
  let unsubscribe: () => void;
  const children: ChildProcess[] = [];
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "0-stale-lock-")));
    db = join(dir, "0.db");
    events = [];
    _resetDiagnosticsForTests();
    unsubscribe = subscribeDiagnostics({ emit: e => { events.push(e); } });
  });
  afterEach(async () => {
    unsubscribe();
    for (const p of children.splice(0)) await killAndWait(p);
    delete process.env[STALE_LOCK_ENV];
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the threshold from the environment with a 5 s floor", () => {
    expect(staleLockThresholdMs({})).toBe(DEFAULT_STALE_LOCK_MS);
    expect(staleLockThresholdMs({ [STALE_LOCK_ENV]: "60000" })).toBe(60_000);
    expect(staleLockThresholdMs({ [STALE_LOCK_ENV]: "10" })).toBe(MIN_STALE_LOCK_MS);
    expect(staleLockThresholdMs({ [STALE_LOCK_ENV]: "abc" })).toBe(DEFAULT_STALE_LOCK_MS);
  });

  it("recovers after a writer is SIGKILLed mid-transaction, keeps integrity ok and the committed data", async () => {
    const seed = createShimmedDatabase(db);
    seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    seed.prepare("INSERT INTO t (v) VALUES (?)").run("committed");
    seed.close();

    const holder = await startHolder(db, dir);
    children.push(holder);
    expect(existsSync(`${db}.lock`)).toBe(true);
    await killAndWait(holder);
    expect(existsSync(`${db}.lock`)).toBe(true); // left behind by the kill
    expect(existsSync(`${db}-journal`)).toBe(true); // hot journal of the killed transaction

    // Younger than the threshold: not touched.
    expect(recoverStaleDatabaseLock(db)).toBe(false);
    expect(existsSync(`${db}.lock`)).toBe(true);

    backdate(`${db}.lock`, 60_000);
    const reopened = createShimmedDatabase(db); // opening recovers
    try {
      expect(existsSync(`${db}.lock`)).toBe(false);
      expect(events.some(e => e.code === "db_stale_lock_removed")).toBe(true);
      // SQLite's own hot-journal recovery rolls the killed transaction back on first use.
      expect(reopened.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(reopened.prepare("SELECT v FROM t").all()).toEqual([{ v: "committed" }]);
      reopened.prepare("INSERT INTO t (v) VALUES (?)").run("after");
      expect(reopened.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 2 });
    } finally { reopened.close(); }
    expect(existsSync(`${db}-journal`)).toBe(false);
  }, 60_000);

  it("recovers by itself within the configured threshold (real time)", async () => {
    process.env[STALE_LOCK_ENV] = "5000";
    createShimmedDatabase(db).close();
    const holder = await startHolder(db, dir);
    children.push(holder);
    await killAndWait(holder);
    expect(existsSync(`${db}.lock`)).toBe(true);
    const started = Date.now();
    for (;;) {
      if (recoverStaleDatabaseLock(db)) break;
      if (Date.now() - started > 9000) throw new Error("lock was not recovered within the threshold");
      await new Promise(r => setTimeout(r, 250));
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    const reopened = createShimmedDatabase(db);
    try { expect(reopened.pragma("integrity_check", { simple: true })).toBe("ok"); } finally { reopened.close(); }
  }, 30_000);

  it("recovers when a statement reports the lock of an already open connection", async () => {
    const seed = createShimmedDatabase(db);
    seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    const holder = await startHolder(db, dir);
    children.push(holder);
    // Not yet stale: the write fails like before.
    expect(() => seed.prepare("INSERT INTO t (v) VALUES ('a')").run()).toThrow(/locked/i);
    await killAndWait(holder);
    backdate(`${db}.lock`, 60_000);
    seed.prepare("INSERT INTO t (v) VALUES ('b')").run();
    expect(seed.prepare("SELECT v FROM t").all()).toEqual([{ v: "b" }]);
    seed.close();
  }, 60_000);

  it("never breaks the lock of a live holder, however old", async () => {
    createShimmedDatabase(db).close();
    const holder = await startHolder(db, dir);
    children.push(holder);
    backdate(`${db}.lock`, 10 * 60_000);
    expect(recoverStaleDatabaseLock(db)).toBe(false);
    expect(existsSync(`${db}.lock`)).toBe(true);
    const other = createShimmedDatabase(db);
    try { expect(() => other.prepare("CREATE TABLE u (id INTEGER)").run()).toThrow(/locked/i); } finally { other.close(); }
    expect(existsSync(`${db}.lock`)).toBe(true);
    expect(holder.exitCode).toBeNull();
  }, 30_000);

  it("never breaks the lock of a live read-only connection, however old", async () => {
    process.env[STALE_LOCK_ENV] = "5000";
    const seed = createShimmedDatabase(db);
    seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    seed.close();
    const reader = await startHolder(db, dir, "read");
    children.push(reader);
    expect(existsSync(`${db}.lock`)).toBe(true);
    backdate(`${db}.lock`, 10 * 60_000);
    expect(recoverStaleDatabaseLock(db)).toBe(false);
    const other = createShimmedDatabase(db);
    try { expect(() => other.prepare("INSERT INTO t (v) VALUES ('x')").run()).toThrow(/locked/i); } finally { other.close(); }
    expect(existsSync(`${db}.lock`)).toBe(true);
    // Once the reader is gone, its registration no longer protects the lock.
    await killAndWait(reader);
    expect(recoverStaleDatabaseLock(db)).toBe(true);
  }, 30_000);

  it("a connection does not remove a lock directory it did not create when it unlocks", () => {
    const handle = createShimmedDatabase(db);
    try {
      handle.exec("CREATE TABLE t (id INTEGER)");
      handle.exec("BEGIN IMMEDIATE");
      handle.exec("INSERT INTO t VALUES (1)");
      // Another process removed this lock as stale and took a new one of its own.
      rmdirSync(`${db}.lock`);
      mkdirSync(`${db}.lock`);
      handle.exec("COMMIT");
      expect(existsSync(`${db}.lock`)).toBe(true);
      rmdirSync(`${db}.lock`);
      handle.exec("INSERT INTO t VALUES (2)"); // its own lock is still released normally
      expect(existsSync(`${db}.lock`)).toBe(false);
    } finally { handle.close(); }
  });

  describe("liveness decisions", () => {
    const makeLock = (ageMs = 60_000) => { mkdirSync(`${db}.lock`); backdate(`${db}.lock`, ageMs); };
    const record = (pid: number) => JSON.stringify({ pid, startTime: null, token: "t" });

    it("a dead registered owner does not protect the lock; a live one does", () => {
      makeLock();
      writeFileSync(`${db}.owner.${deadPid()}`, record(deadPid()));
      expect(recoverStaleDatabaseLock(db, { probe: probeDead })).toBe(true);
      expect(existsSync(`${db}.lock`)).toBe(false);

      makeLock();
      writeFileSync(`${db}.owner.${process.ppid}`, record(process.ppid));
      expect(recoverStaleDatabaseLock(db)).toBe(false);
      expect(existsSync(`${db}.lock`)).toBe(true);
    });

    it("ignores this process's own registration", () => {
      makeLock();
      const handle = createShimmedDatabase(db); // registers this process (opening may recover nothing: lock is old but we own it)
      try { expect(existsSync(`${db}.owner.${process.pid}`)).toBe(true); } finally { handle.close(); }
      makeLock();
      writeFileSync(`${db}.owner.${process.pid}`, record(process.pid));
      expect(recoverStaleDatabaseLock(db)).toBe(true);
    });

    it("an unregistered live holder (recorded in the holder file) protects the lock, a dead one does not", () => {
      makeLock();
      writeFileSync(holderPath(db), record(process.ppid));
      expect(recoverStaleDatabaseLock(db)).toBe(false);
      writeFileSync(holderPath(db), record(deadPid()));
      expect(recoverStaleDatabaseLock(db, { probe: probeDead })).toBe(true);
      expect(existsSync(holderPath(db))).toBe(false);
    });

    it("never removes a non-empty directory or touches anything but the lock", () => {
      makeLock();
      writeFileSync(join(`${db}.lock`, "x"), "data");
      expect(recoverStaleDatabaseLock(db)).toBe(false);
      expect(existsSync(join(`${db}.lock`, "x"))).toBe(true);
    });

    it("two recoveries at once remove the lock exactly once without throwing", () => {
      makeLock();
      const results = [recoverStaleDatabaseLock(db), recoverStaleDatabaseLock(db)];
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(existsSync(`${db}.lock`)).toBe(false);
    });

    it("keeps a lock younger than the threshold even when no process is live", () => {
      makeLock(1_000);
      expect(recoverStaleDatabaseLock(db)).toBe(false);
      expect(recoverStaleDatabaseLock(db, { now: () => Date.now() + 40_000 })).toBe(true);
    });

    it("does not remove a lock while a connection of this process is inside a transaction", () => {
      const handle = createShimmedDatabase(db);
      try {
        handle.exec("CREATE TABLE t (id INTEGER)");
        handle.exec("BEGIN IMMEDIATE");
        handle.exec("INSERT INTO t VALUES (1)");
        expect(existsSync(`${db}.lock`)).toBe(true);
        backdate(`${db}.lock`, 10 * 60_000);
        expect(recoverStaleDatabaseLock(db)).toBe(false);
        expect(existsSync(`${db}.lock`)).toBe(true);
        handle.exec("COMMIT");
      } finally { handle.close(); }
    });
  });

  describe("pid lock files of the JSON stores", () => {
    const lockFor = (stateDir: string) => join(stateDir, `${createHash("sha256").update("w").digest("hex")}.json.lock`);

    it("recover a lock file left by a dead process and keep one held by a live or unknown one", async () => {
      const rooms = new FileCollaborationRoomStore({ workspaceId: "w", stateDir: join(dir, "rooms") });
      const access = new FileFindingsAccessKeyStore({ workspaceId: "w", stateDir: join(dir, "access") });
      const save = () => rooms.saveRooms([]);
      const revoke = () => access.revokeSync("missing", new Date().toISOString());
      for (const [lock, attempt] of [[lockFor(join(dir, "rooms")), save], [lockFor(join(dir, "access")), revoke]] as const) {
        writeFileSync(lock, String(deadPid()));
        await attempt();
        expect(existsSync(lock)).toBe(false);
        writeFileSync(lock, String(process.ppid));
        await expect(async () => attempt()).rejects.toThrow(/busy/);
        writeFileSync(lock, "");
        await expect(async () => attempt()).rejects.toThrow(/busy/);
        expect(existsSync(lock)).toBe(true);
        rmSync(lock);
      }
    });
  });
});
