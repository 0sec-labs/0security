import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { osecDB } from "./database.js";
import { createShimmedDatabase } from "./wasm-shim.js";
import {
  AGENT_CHILD_ROLE, ALLOW_SECOND_WRITER_ENV, DB_ROLE_ENV, DatabaseSecondWriterError, agentChildEnv, applyConcurrencyPragmas,
  assertAgentChildMayWrite, checkDatabaseIntegrity, isAgentChildProcess,
} from "./database-concurrency-policy.js";
import { isDatabaseCorruptionText } from "../shared/database-errors.js";

const dirs: string[] = [];
const tmp = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "0-policy-"))); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
const bunChild = resolve(import.meta.dirname, "__fixtures__/bun-mixed-child.ts");

function ownerFile(db: string, pid: number): string {
  const file = `${db}.owner.${pid}`;
  writeFileSync(file, JSON.stringify({ pid, startTime: null, token: "abc" }));
  return file;
}

describe("agent-child role", () => {
  it("marks child environments and reads the marker", () => {
    expect(isAgentChildProcess({})).toBe(false);
    expect(isAgentChildProcess(agentChildEnv({}))).toBe(true);
    expect(agentChildEnv({ A: "1" })[DB_ROLE_ENV]).toBe(AGENT_CHILD_ROLE);
  });

  it("refuses a writable open while another live process owns the database", () => {
    const db = join(tmp(), "0.db");
    const owner = spawn("sleep", ["30"]);
    try {
      ownerFile(db, owner.pid!);
      const env = agentChildEnv({});
      expect(() => assertAgentChildMayWrite(db, { env })).toThrow(DatabaseSecondWriterError);
      expect(() => assertAgentChildMayWrite(db, { env })).toThrow(/read-only command/);
      // Not a child, or explicitly allowed: no refusal.
      expect(() => assertAgentChildMayWrite(db, { env: {} })).not.toThrow();
      expect(() => assertAgentChildMayWrite(db, { env: { ...env, [ALLOW_SECOND_WRITER_ENV]: "1" } })).not.toThrow();
    } finally { owner.kill(); }
  });

  it("is not blocked by a stale owner file of a dead pid, and removes it", () => {
    const db = join(tmp(), "0.db");
    const dead = spawnSync("true");
    const file = ownerFile(db, 2_000_000 + (dead.pid ?? 1));
    expect(() => assertAgentChildMayWrite(db, { env: agentChildEnv({}) })).not.toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it("is not blocked by its own registration", () => {
    const db = join(tmp(), "0.db");
    const own = new osecDB(db);
    try { expect(() => assertAgentChildMayWrite(db, { env: agentChildEnv({}) })).not.toThrow(); } finally { own.close(); }
  });

  it("osecDB refuses a writable open for an agent child but allows readOnly", () => {
    const db = join(tmp(), "0.db");
    new osecDB(db).close();
    const owner = spawn("sleep", ["30"]);
    const saved = process.env[DB_ROLE_ENV];
    try {
      ownerFile(db, owner.pid!);
      process.env[DB_ROLE_ENV] = AGENT_CHILD_ROLE;
      expect(() => new osecDB(db)).toThrow(DatabaseSecondWriterError);
      const reader = new osecDB(db, { readOnly: true });
      expect(reader.listScans()).toEqual([]);
      reader.close();
    } finally {
      if (saved === undefined) delete process.env[DB_ROLE_ENV]; else process.env[DB_ROLE_ENV] = saved;
      owner.kill();
    }
  });
});

describe("connection pragmas", () => {
  it("waits for locks on every engine and leaves the Node WASM journal mode alone", () => {
    const db = createShimmedDatabase(":memory:");
    try {
      const applied = applyConcurrencyPragmas(db, { bun: false });
      expect(db.pragma("busy_timeout", { simple: true })).toBe(15000);
      expect(applied.journalMode).toBeUndefined();
    } finally { db.close(); }
  });

  /** Fake connection that records PRAGMAs, to check the Bun decisions without a Bun runtime. */
  function fakeConnection(initialMode: string) {
    let mode = initialMode;
    const calls: string[] = [];
    const conn = {
      writeLockedTransactions: false,
      pragma(query: string) {
        calls.push(query);
        const set = /^journal_mode = (\w+)$/.exec(query);
        if (set) { mode = set[1]!.toLowerCase(); return mode; }
        if (query === "journal_mode") return mode;
        return undefined;
      },
    };
    return { conn: conn as unknown as Parameters<typeof applyConcurrencyPragmas>[0], calls, raw: conn };
  }

  it("asks a Bun writer for the rollback journal by default and for WAL only with ZERO_DB_JOURNAL_MODE=wal", () => {
    const fresh = fakeConnection("delete");
    expect(applyConcurrencyPragmas(fresh.conn, { bun: true, env: {} })).toEqual({ journalMode: "delete", synchronous: "FULL" });
    expect(fresh.calls.some(c => c.startsWith("journal_mode ="))).toBe(false);
    expect(fresh.raw.writeLockedTransactions).toBe(true);

    const leftInWal = fakeConnection("wal");
    expect(applyConcurrencyPragmas(leftInWal.conn, { bun: true, env: {} })).toEqual({ journalMode: "delete", synchronous: "FULL" });
    expect(leftInWal.calls).toContain("journal_mode = DELETE");
    // The switch does not wait out the busy timeout, and the timeout is restored afterwards.
    expect(leftInWal.calls.slice(-3)).toEqual(["busy_timeout = 0", "journal_mode = DELETE", "busy_timeout = 15000"]);

    const optIn = fakeConnection("delete");
    expect(applyConcurrencyPragmas(optIn.conn, { bun: true, env: { ZERO_DB_JOURNAL_MODE: " WAL " } })).toEqual({ journalMode: "wal", synchronous: "NORMAL" });
    expect(optIn.calls).toContain("journal_mode = WAL");

    const explicitDelete = fakeConnection("wal");
    expect(applyConcurrencyPragmas(explicitDelete.conn, { bun: true, env: { ZERO_DB_JOURNAL_MODE: "delete" } }).journalMode).toBe("delete");

    const readOnly = fakeConnection("wal");
    expect(applyConcurrencyPragmas(readOnly.conn, { bun: true, readOnly: true, env: {} }).journalMode).toBeUndefined();
    expect(readOnly.calls).toEqual(["busy_timeout = 15000"]);
  });

  it("keeps the current mode when the switch is refused because another process has the file open", () => {
    const busy = fakeConnection("wal");
    const original = busy.raw.pragma.bind(busy.raw);
    busy.raw.pragma = (query: string) => { if (query.startsWith("journal_mode =")) throw new Error("database is locked"); return original(query); };
    expect(applyConcurrencyPragmas(busy.conn, { bun: true, env: {} })).toEqual({ journalMode: "wal", synchronous: "NORMAL" });
    expect(busy.calls.lastIndexOf("busy_timeout = 15000")).toBeGreaterThan(busy.calls.indexOf("busy_timeout = 0"));
  });

  it.runIf(hasBun)("leaves a Bun-opened database in the rollback journal by default and in WAL only when asked", () => {
    const dir = tmp();
    const script = join(dir, "probe.ts");
    writeFileSync(script, `import { osecDB } from ${JSON.stringify(resolve(import.meta.dirname, "database.ts"))};
import { createShimmedDatabase } from ${JSON.stringify(resolve(import.meta.dirname, "wasm-shim.ts"))};
const db = new osecDB(process.argv[2]); db.close();
const raw = createShimmedDatabase(process.argv[2], { readOnly: true });
console.log(String(raw.pragma("journal_mode", { simple: true }))); raw.close();`);
    const run = (file: string, env: Record<string, string>) => spawnSync("bun", [script, file], { env: { PATH: process.env["PATH"] ?? "", HOME: dir, ...env }, encoding: "utf8" });
    // File format bytes 18/19: 1 = rollback journal, 2 = WAL. The Node WASM engine opens only 1.
    const header = (file: string) => [...readFileSync(file).subarray(18, 20)];

    const byDefault = join(dir, "a.db");
    const def = run(byDefault, {});
    expect(def.stdout.trim(), def.stderr).toBe("delete");
    expect(header(byDefault)).toEqual([1, 1]);
    expect(existsSync(`${byDefault}-wal`)).toBe(false);

    const explicitDelete = join(dir, "b.db");
    expect(run(explicitDelete, { ZERO_DB_JOURNAL_MODE: "delete" }).stdout.trim()).toBe("delete");
    expect(header(explicitDelete)).toEqual([1, 1]);

    const optIn = join(dir, "c.db");
    const wal = run(optIn, { ZERO_DB_JOURNAL_MODE: "wal" });
    expect(wal.stdout.trim(), wal.stderr).toBe("wal");
    expect(header(optIn)).toEqual([2, 2]);

    // A file an older Bun build left in WAL goes back to the rollback journal on the next default Bun open.
    const back = run(optIn, {});
    expect(back.stdout.trim(), back.stderr).toBe("delete");
    expect(header(optIn)).toEqual([1, 1]);
  });
});

describe("integrity check", () => {
  it("reports ok for a healthy database and never throws for a damaged one", () => {
    const dir = tmp();
    const path = join(dir, "0.db");
    const db = new osecDB(path);
    expect(db.checkIntegrity()).toEqual({ ok: true, check: "quick_check" });
    db.close();
    const raw = createShimmedDatabase(":memory:");
    raw.close();
    const closed = checkDatabaseIntegrity(raw);
    expect(closed.ok).toBe(false);
    expect(closed.message).toBeTruthy();
  });

  it("recognises SQLite corruption wording", () => {
    for (const text of [
      "database disk image is malformed", "SQLITE_CORRUPT: x", "Tree 5 page 5 cell 2: 2nd reference to page 9",
      "file is not a database", "/x/0.db is damaged. Usual causes", "row 3 missing from index idx_findings_scan_id",
    ]) expect(isDatabaseCorruptionText(text), text).toBe(true);
    for (const text of ["database is locked", "fetch failed", "ECONNRESET", undefined]) expect(isDatabaseCorruptionText(text), String(text)).toBe(false);
  });
});

describe.runIf(hasBun)("several Bun processes on one database", () => {
  // The rollback journal syncs every commit (synchronous=FULL), so its throughput under five busy writers is lower than
  // WAL's; fewer rows per process keep the run inside the busy timeout on a loaded machine. Correctness is the point.
  it.each([["rollback journal (default)", {}, 6], ["WAL (opt-in)", { ZERO_DB_JOURNAL_MODE: "wal" }, 12]] as const)("lose no row and keep integrity_check ok while readers and writers interleave: %s", async (_mode, extraEnv, rows) => {
    const dir = tmp();
    const path = join(dir, "0.db");
    new osecDB(path).close();
    const tags = ["a", "b", "c", "d", "e"];
    const results = await Promise.all(tags.map(tag => new Promise<{ code: number | null; out: string; err: string }>(done => {
      const p = spawn("bun", [bunChild, path, tag, String(rows)], { env: { PATH: process.env["PATH"] ?? "", HOME: dir, ...extraEnv } });
      let out = "", err = "";
      p.stdout.on("data", d => { out += d; });
      p.stderr.on("data", d => { err += d; });
      p.on("close", code => done({ code, out, err }));
    })));
    for (const r of results) { expect(r.err).not.toMatch(/malformed|corrupt/i); expect(r.code, r.err).toBe(0); expect(JSON.parse(r.out.trim().split("\n").pop()!)).toMatchObject({ ok: true }); }
    // Node's WASM engine cannot read WAL files (it refuses them on purpose), so check with Bun itself in both modes.
    const verify = spawnSync("bun", [resolve(import.meta.dirname, "__fixtures__/bun-integrity-check.ts"), path], { encoding: "utf8" });
    expect(verify.stderr).toBe("");
    expect(JSON.parse(verify.stdout)).toEqual({ integrity: ["ok"], findings: tags.length * rows });
    // Header bytes 18/19: the default run leaves a file the npm build opens as is (1 = rollback journal, 2 = WAL).
    expect([...readFileSync(path).subarray(18, 20)]).toEqual("ZERO_DB_JOURNAL_MODE" in extraEnv ? [2, 2] : [1, 1]);
  }, 120_000);
});

describe("agent-child role covers every store, not only osecDB", () => {
  it("refuses createShimmedDatabase and the coverage ledger while a scan owns the file (the model-run nested `0 scan` that left a stale .lock)", async () => {
    const db = join(tmp(), "0.db");
    const owner = spawn("sleep", ["30"]);
    const saved = { role: process.env[DB_ROLE_ENV], allow: process.env[ALLOW_SECOND_WRITER_ENV] };
    try {
      ownerFile(db, owner.pid!);
      process.env[DB_ROLE_ENV] = AGENT_CHILD_ROLE;
      delete process.env[ALLOW_SECOND_WRITER_ENV];
      expect(() => createShimmedDatabase(db)).toThrow(DatabaseSecondWriterError);
      const { CoverageLedger } = await import("./coverage-ledger.js");
      expect(() => new CoverageLedger(db)).toThrow(DatabaseSecondWriterError);
      // read-only opens stay allowed
      expect(existsSync(`${db}.lock`)).toBe(false);
    } finally {
      if (saved.role === undefined) delete process.env[DB_ROLE_ENV]; else process.env[DB_ROLE_ENV] = saved.role;
      if (saved.allow !== undefined) process.env[ALLOW_SECOND_WRITER_ENV] = saved.allow;
      owner.kill();
    }
  });
});
