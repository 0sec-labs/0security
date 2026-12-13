import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osecDB } from "./database.js";
import { createShimmedDatabase } from "./wasm-shim.js";
import { SecurityWorkflowStore } from "./security-workflows.js";
import { isWalModeDatabase, prepareWalDatabaseForWasm } from "./wal-conversion.js";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "0-wal-convert-"));
  dirs.push(dir);
  return join(dir, "0.db");
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A file a Bun build of 0 left behind: WAL header, cleanly closed, 0-byte -wal (the reported upgrade state). */
function bunLeftWalDatabase(path: string): void {
  const native = new DatabaseSync(path);
  native.exec("PRAGMA journal_mode = WAL; CREATE TABLE kept (value TEXT); INSERT INTO kept VALUES ('from bun');");
  native.close();
  writeFileSync(`${path}-wal`, "");
  writeFileSync(`${path}-shm`, Buffer.alloc(32768));
}

function readKept(path: string): string[] {
  const db = createShimmedDatabase(path);
  try { return (db.prepare("SELECT value FROM kept ORDER BY rowid").all() as Array<{ value: string }>).map(row => row.value); }
  finally { db.close(); }
}

describe("WAL-mode databases under the Node WASM engine", () => {
  it("opens a database a Bun build left in WAL mode (empty -wal) and keeps its rows", () => {
    const path = tempDb();
    bunLeftWalDatabase(path);
    expect(isWalModeDatabase(path)).toBe(true);
    expect(statSync(`${path}-wal`).size).toBe(0);

    expect(readKept(path)).toEqual(["from bun"]);
    expect(isWalModeDatabase(path)).toBe(false);
  });

  it("lets the console's workflow store and the main database open it (regression: 'unable to open database file')", () => {
    const path = tempDb();
    bunLeftWalDatabase(path);
    const store = new SecurityWorkflowStore(path);
    expect(store.list()).toEqual([]);
    const db = new osecDB(path);
    db.close();
    expect(readKept(path)).toEqual(["from bun"]);
  });

  it("checkpoints committed rows that live only in the -wal file", () => {
    const source = tempDb();
    const native = new DatabaseSync(source);
    native.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE kept (value TEXT);");
    native.exec("INSERT INTO kept VALUES ('only in wal');");
    // Copy while the writer is still open: the row is committed in the WAL, not yet in the main file (a killed writer).
    const path = tempDb();
    for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${source}${suffix}`, `${path}${suffix}`);
    native.close();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);

    expect(readKept(path)).toEqual(["only in wal"]);
    expect(isWalModeDatabase(path)).toBe(false);
  });

  it("refuses and changes nothing while another process holds the file open in WAL mode", () => {
    const path = tempDb();
    bunLeftWalDatabase(path);
    const holder = new DatabaseSync(path);
    holder.exec("PRAGMA journal_mode = WAL; SELECT * FROM kept;");
    try {
      const before = readFileSync(path);
      expect(() => prepareWalDatabaseForWasm(path, { readOnly: false })).toThrow(/WAL-mode database/);
      expect(readFileSync(path).subarray(0, 100)).toEqual(before.subarray(0, 100));
      expect(isWalModeDatabase(path)).toBe(true);
    } finally { holder.close(); }
  });

  it("refuses while another live 0 process is registered as owner", () => {
    const path = tempDb();
    bunLeftWalDatabase(path);
    writeFileSync(`${path}.owner.424242`, JSON.stringify({ pid: 424242, startTime: "x", token: "t" }));
    const deps = { probe: () => undefined, startTime: () => "x" };
    expect(() => prepareWalDatabaseForWasm(path, { readOnly: false }, deps)).toThrow(/another 0 process \(pid 424242\)/);
    expect(isWalModeDatabase(path)).toBe(true);
  });

  it("never converts on a read-only open or without node:sqlite", () => {
    const path = tempDb();
    bunLeftWalDatabase(path);
    expect(() => createShimmedDatabase(path, { readOnly: true })).toThrow(/native SQLite connection to checkpoint/);
    expect(() => prepareWalDatabaseForWasm(path, { readOnly: false }, { nativeSqlite: null })).toThrow(/no built-in node:sqlite/);
    expect(isWalModeDatabase(path)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(true);
  });
});
