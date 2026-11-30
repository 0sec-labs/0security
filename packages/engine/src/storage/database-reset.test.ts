import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resetOsecDatabase } from "./database-lifecycle.js";
import { osecDB } from "./database.js";

const pkgDir = resolve(import.meta.dirname, "../..");
const childScript = resolve(import.meta.dirname, "__fixtures__/database-owner-child.ts");
const cleanEnv = (home: string) => ({ PATH: process.env["PATH"] ?? "", HOME: home });

function startOwner(path: string, home: string): Promise<{ child: ChildProcess; pid: number }> {
  const child = spawn(process.execPath, ["--import", "tsx", childScript, path], { cwd: pkgDir, env: cleanEnv(home), stdio: ["pipe", "pipe", "pipe"] });
  return new Promise((resolveChild, reject) => {
    let error = "";
    let output = "";
    child.stderr!.on("data", chunk => { error += String(chunk); });
    child.stdout!.on("data", chunk => {
      output += String(chunk);
      const ready = /^READY (\d+)$/m.exec(output);
      if (ready) resolveChild({ child, pid: Number(ready[1]) });
    });
    child.once("error", reject);
    child.once("close", code => reject(new Error(`owner child exited before READY (${code}): ${error}`)));
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise(resolveExit => child.once("close", () => resolveExit()));
}

describe("resetOsecDatabase", () => {
  let dir: string;
  let db: string;
  let children: ChildProcess[];
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-reset-")); db = join(dir, "0.db"); });
  beforeEach(() => { children = []; });
  afterEach(async () => {
    const exits: Promise<void>[] = [];
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      exits.push(waitForExit(child));
      child.kill("SIGKILL");
    }
    await Promise.all(exits);
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes the database and sidecars, including a stale lock directory", () => {
    for (const s of ["", "-wal", "-shm", "-journal"]) writeFileSync(db + s, "x");
    mkdirSync(`${db}.lock`);
    const stale = new Date(Date.now() - 6 * 60_000);
    utimesSync(`${db}.lock`, stale, stale);
    expect(resetOsecDatabase(db)).toBe(db);
    for (const s of ["", "-wal", "-shm", "-journal", ".lock"]) expect(existsSync(db + s)).toBe(false);
  });

  it("refuses reset while this process still has every handle counted as open", () => {
    const first = new osecDB(db);
    const second = new osecDB(db);
    try {
      expect(() => resetOsecDatabase(db)).toThrow(
        /this process still has the database open \(2 handle\(s\)\); close it first/,
      );
    } finally {
      second.close();
      first.close();
    }
    expect(resetOsecDatabase(db)).toBe(db);
  });

  it("refuses a recently modified non-symlink lock with the legacy warning", () => {
    writeFileSync(db, "valuable");
    mkdirSync(`${db}.lock`);
    const now = Date.now();
    utimesSync(`${db}.lock`, new Date(now - 1_000), new Date(now - 1_000));
    expect(() => resetOsecDatabase(db, { now: () => now })).toThrow(
      /was modified recently and may be held by a running process/,
    );
    expect(readFileSync(db, "utf8")).toBe("valuable");
    expect(existsSync(`${db}.lock`)).toBe(true);
  });

  it("refuses a dead process maintenance claim without moving or deleting anything", () => {
    writeFileSync(db, "valuable");
    writeFileSync(`${db}-journal`, "journal");
    const maintenance = `${db}.maintenance`;
    const canonicalMaintenance = `${realpathSync(db)}.maintenance`;
    const claim = { pid: 424_242, token: "dead-token", operation: "repair" };
    writeFileSync(maintenance, JSON.stringify(claim));
    const dead = () => { throw Object.assign(new Error("dead"), { code: "ESRCH" }); };

    expect(() => resetOsecDatabase(db, { probe: dead })).toThrow(
      `Refusing to reset ${db}: ${canonicalMaintenance} was left by process ${claim.pid}, ` +
      "which is no longer running. Remove it and retry.",
    );
    expect(readFileSync(db, "utf8")).toBe("valuable");
    expect(readFileSync(`${db}-journal`, "utf8")).toBe("journal");
    expect(JSON.parse(readFileSync(maintenance, "utf8"))).toEqual(claim);
  });

  it("canonicalizes symlink aliases before checking in-process owners", () => {
    const target = join(dir, "target.db");
    const owner = new osecDB(target);
    symlinkSync(target, db);
    try {
      expect(() => resetOsecDatabase(db)).toThrow(/this process still has the database open \(1 handle\(s\)\)/);
      expect(existsSync(target)).toBe(true);
      expect(existsSync(db)).toBe(true);
    } finally { owner.close(); }
  });

  it("refuses to delete anything for a real idle owner when the PID probe returns EPERM", async () => {
    new osecDB(db).close();
    const { child: owner, pid: ownerPid } = await startOwner(db, dir); children.push(owner);
    writeFileSync(`${db}-journal`, "j");
    const before = readFileSync(db);

    const eperm = () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); };
    let message = "";
    try { resetOsecDatabase(db, { probe: eperm }); }
    catch (error) { message = (error as Error).message; }
    expect(message).toMatch(new RegExp(`process ${ownerPid} has the database open`));
    expect(message).toMatch(/owner record .*\.owners\//);
    expect(message).toMatch(/if no such 0 process is running, remove that file/);
    expect(readFileSync(db)).toEqual(before);
    expect(existsSync(db)).toBe(true);
    expect(existsSync(`${db}-journal`)).toBe(true);
    const exited = waitForExit(owner);
    owner.stdin!.end("close\n");
    await exited;
  }, 30_000);

  it("removes -journal only when no lock holder exists (no lock: removed)", () => {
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
    resetOsecDatabase(db);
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
