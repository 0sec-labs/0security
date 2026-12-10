import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { osecDB, repairOsecDatabase, resetOsecDatabase } from "./database.js";
import { backupCorruptDatabase } from "./database-lifecycle.js";
import { listLiveDatabaseOwners, processStartTime } from "./database-ownership.js";

const pkgDir = resolve(import.meta.dirname, "../..");
// node + the tsx CLI: node_modules/.bin/tsx is a .cmd shim on Windows, which spawn cannot start without a shell.
const tsx = process.execPath;
const tsxCli = resolve(pkgDir, "node_modules/tsx/dist/cli.mjs");
const winEnv = (home: string): Record<string, string> => ({ USERPROFILE: home, ...(process.env["SystemRoot"] ? { SystemRoot: process.env["SystemRoot"] } : {}) });
const fixture = resolve(import.meta.dirname, "__fixtures__/database-owner-child.ts");
const esrch = () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); };

type Owner = { child: ChildProcess; pid: number };
const children: ChildProcess[] = [];
function startChild(db: string, mode: "idle" | "txn", home: string): Promise<Owner> {
  const child = spawn(tsx, [tsxCli, fixture, db, mode], { env: { PATH: process.env["PATH"] ?? "", HOME: home, ...winEnv(home) }, cwd: pkgDir });
  children.push(child);
  return new Promise((ok, bad) => {
    let err = "";
    child.stderr!.on("data", d => { err += d; });
    child.stdout!.on("data", d => { const m = /READY (\d+)/.exec(String(d)); if (m) ok({ child, pid: Number(m[1]) }); });
    child.on("error", bad);
    child.on("close", () => bad(new Error(`child exited: ${err}`)));
  });
}
const exited = (child: ChildProcess) => child.exitCode !== null ? Promise.resolve() : new Promise(r => child.once("close", r));
const sessions = (dir: string) => readdirSync(dir).filter(n => n.includes(".owner."));
const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(n => [n, readdirSync(dir).includes(n) ? JSON.stringify(readFileSyncSafe(join(dir, n))) : ""]));
function readFileSyncSafe(p: string): string { try { return readFileSync(p, "utf8"); } catch { return "<dir>"; } }

describe("repair/reset liveness (real processes)", () => {
  let dir: string;
  let db: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "0-liveness-"));
    db = join(dir, "0.db");
    new osecDB(db).close();
  });
  afterEach(() => {
    for (const c of children.splice(0)) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  });

  it("registers a session file while open and removes it on close", () => {
    const handle = new osecDB(db);
    expect(sessions(dir)).toEqual([`0.db.owner.${process.pid}`]);
    handle.close();
    expect(sessions(dir)).toEqual([]);
  });

  it("sees a process that opened the database through a symlink, whichever name repair is given", async () => {
    const linkDir = mkdtempSync(join(tmpdir(), "0-liveness-link-"));
    const link = join(linkDir, "via-link.db");
    symlinkSync(db, link);
    try {
      const { pid } = await startChild(link, "idle", dir);
      // The session is registered beside the real file, where repair looks, not beside the link.
      expect(sessions(dir)).toContain(`0.db.owner.${pid}`);
      expect(sessions(linkDir)).toEqual([]);
      const before = snapshot(dir);
      expect(() => repairOsecDatabase(db)).toThrow(new RegExp(`process ${pid} has the database open`));
      expect(() => repairOsecDatabase(link)).toThrow(new RegExp(`process ${pid} has the database open`));
      expect(() => resetOsecDatabase(db)).toThrow(new RegExp(`process ${pid} has the database open`));
      expect(snapshot(dir)).toEqual(before);
    } finally { rmSync(linkDir, { recursive: true, force: true }); }
  });

  for (const mode of ["idle", "txn"] as const) {
    it(`refuses repair and reset and moves nothing while a live ${mode} process has it open`, async () => {
      const { child, pid } = await startChild(db, mode, dir);
      const before = snapshot(dir);
      expect(() => repairOsecDatabase(db)).toThrow(new RegExp(`process ${pid} has the database open`));
      expect(() => resetOsecDatabase(db)).toThrow(new RegExp(`process ${pid} has the database open`));
      expect(snapshot(dir)).toEqual(before);
      expect(existsSync(`${db}.repair.lock`)).toBe(false);
      child.stdin!.write("exit\n");
      await exited(child);
      expect(sessions(dir)).toEqual([]);
      expect(repairOsecDatabase(db).backupPath).toBeDefined();
    }, 60_000);
  }

  it("repairs after a killed process left a stale session file, and cleans it", async () => {
    const { child, pid } = await startChild(db, "txn", dir);
    process.kill(pid, "SIGKILL");
    await exited(child);
    expect(existsSync(`${db}.owner.${pid}`)).toBe(true);
    const result = repairOsecDatabase(db, { now: () => Date.now() + 10 * 60_000 });
    expect(existsSync(`${db}.owner.${pid}`)).toBe(false);
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(() => new osecDB(db).close()).not.toThrow();
  }, 60_000);

  it("treats a session whose pid was reused (start time mismatch) as stale", async () => {
    const { child, pid } = await startChild(db, "idle", dir);
    const real = processStartTime(pid);
    if (real === null) return; // platform cannot report start times: the protocol refuses instead (next test)
    // A live pid with a different start time: the original owner died and the pid was reused.
    writeFileSync(`${db}.owner.${pid}`, JSON.stringify({ pid: pid, startTime: `${real}-other-process`, token: "forged" }));
    expect(listLiveDatabaseOwners(db)).toEqual([]);
    expect(existsSync(`${db}.owner.${pid}`)).toBe(false);
  }, 60_000);

  it("refuses when the start time of a live pid cannot be determined", () => {
    writeFileSync(`${db}.owner.${process.pid}`, JSON.stringify({ pid: process.pid, startTime: "x", token: "t" }));
    const before = snapshot(dir);
    expect(() => repairOsecDatabase(db, { startTime: () => null })).toThrow(/has the database open/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("treats a half-written session file as live for a live pid and stale for a dead one", () => {
    writeFileSync(`${db}.owner.${process.pid}`, '{"pid":');
    const before = snapshot(dir);
    expect(() => repairOsecDatabase(db)).toThrow(/cannot be read/);
    expect(snapshot(dir)).toEqual(before);
    rmSync(`${db}.owner.${process.pid}`);
    writeFileSync(`${db}.owner.4000001`, '{"pid":');
    const probe = (pid: number) => { if (pid === 4000001) throw Object.assign(new Error("gone"), { code: "ESRCH" }); };
    expect(repairOsecDatabase(db, { probe }).backupPath).toBeDefined();
    expect(existsSync(`${db}.owner.4000001`)).toBe(false);
  });

  it("refuses a second repair while a live claim exists and does not steal it", () => {
    mkdirSync(`${db}.repair.lock`);
    writeFileSync(join(`${db}.repair.lock`, "owner"), JSON.stringify({ pid: process.pid, startTime: processStartTime(process.pid), token: "other" }));
    const before = snapshot(dir);
    expect(() => repairOsecDatabase(db)).toThrow(/another maintenance operation/);
    expect(() => new osecDB(db)).toThrow(/maintenance/);
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(`${db}.repair.lock`)).toBe(true);
  });

  it("ignores and replaces the claim of a crashed repair", () => {
    mkdirSync(`${db}.repair.lock`);
    writeFileSync(join(`${db}.repair.lock`, "owner"), JSON.stringify({ pid: 4_000_001, startTime: null, token: "dead" }));
    expect(() => new osecDB(db).close()).not.toThrow(); // ordinary opens do not wait on a dead claim
    expect(repairOsecDatabase(db, { probe: esrch }).backupPath).toBeDefined();
    expect(existsSync(`${db}.repair.lock`)).toBe(false);
  });

  it("refuses behind a recently modified VFS lock from an unregistered process", () => {
    mkdirSync(`${db}.lock`);
    const before = snapshot(dir);
    expect(() => repairOsecDatabase(db)).toThrow(/does not register itself/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("aborts a failed sidecar rename before anything is removed and restores the layout", () => {
    for (const s of ["-wal", "-shm", "-journal"]) writeFileSync(db + s, `sidecar${s}`);
    mkdirSync(`${db}.lock`);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(`${db}.lock`, old, old);
    const before = snapshot(dir);
    let calls = 0;
    const rename = (from: string, to: string) => {
      if (++calls === 3) throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
      renameSync(from, to);
    };
    expect(() => repairOsecDatabase(db, { rename })).toThrow(/Nothing was deleted/);
    expect(snapshot(dir)).toEqual(before);
    expect(readFileSync(`${db}-wal`, "utf8")).toBe("sidecar-wal");
    expect(existsSync(`${db}.lock`)).toBe(true);
    expect(existsSync(`${db}.repair.lock`)).toBe(false);
  });

  it("moves the database and every sidecar into one backup set", () => {
    for (const s of ["-wal", "-shm", "-journal"]) writeFileSync(db + s, `sidecar${s}`);
    const result = repairOsecDatabase(db);
    for (const s of ["-wal", "-shm", "-journal"]) {
      expect(readFileSync(`${result.backupPath}${s}`, "utf8")).toBe(`sidecar${s}`);
      expect(existsSync(db + s)).toBe(false);
    }
  });

  it("backupCorruptDatabase without files is a no-op", () => {
    rmSync(db);
    expect(backupCorruptDatabase(db)).toBeNull();
  });
});
