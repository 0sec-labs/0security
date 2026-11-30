import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({
  link: undefined as undefined | ((from: string, to: string) => void),
  open: undefined as undefined | ((path: string, flags: string, mode?: number) => number),
  realOpen: undefined as undefined | ((path: string, flags: string, mode?: number) => number),
}));

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  stub.realOpen = actual.openSync as never;
  return {
    ...actual,
    linkSync: (from: string, to: string) => (stub.link ? stub.link(from, to) : actual.linkSync(from, to)),
    openSync: (path: string, flags: string, mode?: number) =>
      (stub.open ? stub.open(path, flags, mode) : actual.openSync(path, flags, mode)),
  };
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osecDB, repairOsecDatabase } from "./database.js";
import { DatabaseMaintenanceInProgressError, _resetOwnerWarningForTests, processStartTime } from "./database-ownership.js";
import { _resetDiagnosticsForTests, subscribeDiagnostics, type DiagnosticEvent } from "../diagnostics/channel.js";

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const sessions = (dir: string) => readdirSync(dir).filter(n => n.includes(".owner."));

describe("owner registration never blocks opening", () => {
  let dir: string;
  let db: string;
  let events: DiagnosticEvent[];
  let unsubscribe: () => void;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "0-register-"));
    db = join(dir, "0.db");
    events = [];
    _resetDiagnosticsForTests();
    _resetOwnerWarningForTests();
    unsubscribe = subscribeDiagnostics({ emit: e => { events.push(e); } });
  });
  afterEach(() => {
    unsubscribe();
    stub.link = undefined;
    stub.open = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("falls back to exclusive create when hard links are unsupported, and repair still refuses", () => {
    stub.link = () => { throw errno("EPERM"); };
    const handle = new osecDB(db);
    expect(sessions(dir)).toEqual([`0.db.owner.${process.pid}`]);
    expect(events.filter(e => e.code === "db_owner_registration_skipped")).toHaveLength(0);
    expect(() => repairOsecDatabase(db)).toThrow(new RegExp(`process ${process.pid} has the database open`));
    expect(existsSync(db)).toBe(true);
    handle.close();
    expect(sessions(dir)).toEqual([]);
  });

  it("opens normally and warns exactly once when even the fallback fails", () => {
    stub.link = () => { throw errno("EPERM"); };
    stub.open = (path, flags, mode) => {
      if (path.includes(".owner.")) throw errno("EACCES");
      return stub.realOpen!(path, flags, mode);
    };
    const first = new osecDB(db);
    const second = new osecDB(db);
    first.createScan({ target: "https://x.example", depth: "default", format: "json" } as never, "s1");
    expect(sessions(dir)).toEqual([]);
    const warnings = events.filter(e => e.code === "db_owner_registration_skipped");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain(db);
    expect(warnings[0]!.message).toContain("EACCES");
    first.close();
    second.close();
  });
});

describe("maintenance in progress", () => {
  it("still propagates as a typed error when a live repair lock exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "0-register-lock-"));
    const db = join(dir, "0.db");
    try {
      mkdirSync(`${db}.repair.lock`);
      writeFileSync(join(`${db}.repair.lock`, "owner"), JSON.stringify({ pid: process.pid, startTime: processStartTime(process.pid), token: "x" }));
      let thrown: unknown;
      try { new osecDB(db); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(DatabaseMaintenanceInProgressError);
      expect(sessions(dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
