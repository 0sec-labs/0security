import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { osecDB, repairOsecDatabase } from "./database.js";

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

describe("repairOsecDatabase", () => {
  let dir: string;
  let db: string;
  let children: ChildProcess[];
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-repair-")); db = join(dir, "0.db"); });
  beforeEach(() => { children = []; });
  afterEach(async () => {
    const exits: Promise<void>[] = [];
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      exits.push(waitForExit(child));
      child.kill("SIGKILL");
    }
    await Promise.all(exits);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  const expectNoBackup = () => {
    expect(readdirSync(dir).some((name) => name.startsWith("0.db.corrupt-"))).toBe(false);
  };

  it("refuses a real idle database owner without moving the database or its sidecars", async () => {
    new osecDB(db).close();
    const { child: owner, pid: ownerPid } = await startOwner(db, dir); children.push(owner);
    for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix);
    const before = ["", "-wal", "-shm", "-journal"].map(suffix => readFileSync(db + suffix));

    expect(() => repairOsecDatabase(db)).toThrow(new RegExp(`process ${ownerPid} has the database open`));
    expect(["", "-wal", "-shm", "-journal"].map(suffix => readFileSync(db + suffix))).toEqual(before);
    expectNoBackup();
    const exited = waitForExit(owner);
    owner.stdin!.end("close\n");
    await exited;
  }, 30_000);

  it("repairs after the real idle owner exits without explicitly closing", async () => {
    new osecDB(db).close();
    const { child: owner } = await startOwner(db, dir); children.push(owner);
    const exited = waitForExit(owner);
    owner.stdin!.end("exit\n");
    await exited;

    const result = repairOsecDatabase(db);
    expect(result.backupPath).toBeTruthy();
    expect(existsSync(db)).toBe(true);
  }, 30_000);

  it("refuses a directory database path without moving anything", () => {
    mkdirSync(db); writeFileSync(join(db, "precious.txt"), "keep");
    for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix);
    mkdirSync(`${db}.lock`);

    expect(() => repairOsecDatabase(db)).toThrow(/Refusing to repair .*not a regular file/);
    expect(readFileSync(join(db, "precious.txt"), "utf8")).toBe("keep");
    for (const suffix of ["-wal", "-shm", "-journal", ".lock"]) expect(existsSync(db + suffix)).toBe(true);
    expectNoBackup();
  });

  it("ignores the stale owner entry left by a killed real opener", async () => {
    new osecDB(db).close();
    const { child: owner } = await startOwner(db, dir); children.push(owner);
    const exited = waitForExit(owner);
    owner.kill("SIGKILL");
    await exited;

    const result = repairOsecDatabase(db);
    expect(result.backupPath).toBeTruthy();
    expect(existsSync(db)).toBe(true);
  }, 30_000);

  it("requires manual removal of a dead process maintenance claim before repair", () => {
    new osecDB(db).close();
    writeFileSync(`${db}-journal`, "journal");
    const maintenance = `${db}.maintenance`;
    const canonicalMaintenance = `${realpathSync(db)}.maintenance`;
    const claim = { pid: 424_242, token: "dead-token", operation: "reset" };
    writeFileSync(maintenance, JSON.stringify(claim));
    const before = readFileSync(db);
    const dead = () => { throw Object.assign(new Error("dead"), { code: "ESRCH" }); };

    expect(() => repairOsecDatabase(db, { probe: dead })).toThrow(
      `Refusing to repair ${db}: ${canonicalMaintenance} was left by process ${claim.pid}, ` +
      "which is no longer running. Remove it and retry.",
    );
    expect(readFileSync(db)).toEqual(before);
    expect(readFileSync(`${db}-journal`, "utf8")).toBe("journal");
    expect(JSON.parse(readFileSync(maintenance, "utf8"))).toEqual(claim);
    expectNoBackup();

    rmSync(maintenance);
    const result = repairOsecDatabase(db, { probe: dead });
    expect(result.backupPath).toBeTruthy();
    expect(existsSync(db)).toBe(true);
  });

  it("preserves every sidecar in the backup", () => {
    const original = new osecDB(db); original.close();
    writeFileSync(`${db}-wal`, "wal"); writeFileSync(`${db}-shm`, "shm"); writeFileSync(`${db}-journal`, "rollback");

    const result = repairOsecDatabase(db);

    expect(result.path).toBe(db);
    expect(result.backupPath).toMatch(/\.corrupt-/);
    expect(existsSync(db)).toBe(true);
    const backup = result.backupPath!;
    expect(existsSync(backup)).toBe(true);
    expect(readFileSync(`${backup}-wal`, "utf8")).toBe("wal");
    expect(readFileSync(`${backup}-shm`, "utf8")).toBe("shm");
    expect(readFileSync(`${backup}-journal`, "utf8")).toBe("rollback");
  });

  it("rolls back moved files and does not reset when a sidecar rename fails", () => {
    new osecDB(db).close();
    for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(db + suffix, suffix);
    const before = ["", "-wal", "-shm", "-journal"].map(suffix => readFileSync(db + suffix));
    const rename = (from: string, to: string) => {
      if (from === `${db}-shm`) throw Object.assign(new Error("synthetic rename failure"), { code: "EACCES" });
      renameSync(from, to);
    };

    expect(() => repairOsecDatabase(db, { rename })).toThrow(/Failed to back up .*0\.db-shm.*restored/);
    expect(["", "-wal", "-shm", "-journal"].map(suffix => readFileSync(db + suffix))).toEqual(before);
    expectNoBackup();
  });

  it("keeps moved data but removes the disposable lock when only its rename fails", () => {
    new osecDB(db).close();
    writeFileSync(`${db}-journal`, "rollback data");
    mkdirSync(`${db}.lock`);
    const now = Date.now();
    const stale = new Date(now - 6 * 60_000);
    utimesSync(`${db}.lock`, stale, stale);
    const rename = (from: string, to: string) => {
      if (from === `${db}.lock`) throw Object.assign(new Error("synthetic lock rename failure"), { code: "EACCES" });
      renameSync(from, to);
    };

    const result = repairOsecDatabase(db, { rename, now: () => now });

    expect(result.backupPath).toBeTruthy();
    expect(readFileSync(`${result.backupPath}-journal`, "utf8")).toBe("rollback data");
    expect(existsSync(`${result.backupPath}.lock`)).toBe(false);
    expect(existsSync(`${db}.lock`)).toBe(false);
    expect(existsSync(db)).toBe(true);
  });
});
