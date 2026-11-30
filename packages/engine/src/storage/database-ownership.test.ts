import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDatabaseMaintenance } from "./database-ownership.js";
import { osecDB } from "./database.js";

describe("database ownership claims", () => {
  let dir: string;
  let db: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "0-ownership-"));
    db = join(dir, "test.db");
    new osecDB(db).close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("publishes a complete maintenance claim atomically", () => {
    const release = acquireDatabaseMaintenance(db, "reset");
    try {
      expect(JSON.parse(readFileSync(`${db}.maintenance`, "utf8"))).toMatchObject({
        pid: process.pid,
        operation: "reset",
      });
      expect(JSON.parse(readFileSync(`${db}.maintenance`, "utf8")).token).toMatch(/^[0-9a-f-]+$/);
      expect(readdirSync(dir).filter(name => name.includes(".maintenance."))).toEqual([]);
    } finally { release(); }
    expect(existsSync(`${db}.maintenance`)).toBe(false);
  });

  it("ignores an old empty claim without removing it when an ordinary opener proceeds", () => {
    writeFileSync(`${db}.maintenance`, "");
    const stale = new Date(Date.now() - 11_000);
    utimesSync(`${db}.maintenance`, stale, stale);

    const opened = new osecDB(db);
    opened.close();

    expect(readFileSync(`${db}.maintenance`, "utf8")).toBe("");
  });

  it("refuses maintenance for an old malformed claim without moving it", () => {
    writeFileSync(`${db}.maintenance`, "not json");
    const now = Date.now();
    const stale = new Date(now - 11_000);
    utimesSync(`${db}.maintenance`, stale, stale);

    expect(() => acquireDatabaseMaintenance(db, "repair", { now: () => now })).toThrow(
      `Refusing to repair ${db}: ${realpathSync(db)}.maintenance is incomplete or unreadable. ` +
      "If no 0 maintenance is running, remove it and retry.",
    );
    expect(readFileSync(`${db}.maintenance`, "utf8")).toBe("not json");
  });

  it("ignores a dead process claim for ordinary opens without removing it", () => {
    const maintenance = `${db}.maintenance`;
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    const staleClaim = { pid: exited.pid, token: "stale-token", operation: "repair" };
    writeFileSync(maintenance, JSON.stringify(staleClaim));

    const opened = new osecDB(db);
    opened.close();

    expect(JSON.parse(readFileSync(maintenance, "utf8"))).toEqual(staleClaim);
  });

  it("release preserves a replacement claim owned by another acquisition", () => {
    const maintenance = `${db}.maintenance`;
    const release = acquireDatabaseMaintenance(db, "repair");
    const replacement = { pid: 434_343, token: "replacement-token", operation: "reset" };
    rmSync(maintenance);
    writeFileSync(maintenance, JSON.stringify(replacement));

    release();

    expect(JSON.parse(readFileSync(maintenance, "utf8"))).toEqual(replacement);
  });
});
