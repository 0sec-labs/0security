import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { osecDB } from "./database.js";
import { createShimmedDatabase } from "./wasm-shim.js";

// Several 0 processes (parallel scans, a console and a scan) share one HOME and so one database.
// These tests pin the guarantee documented in configuration.md: they serialize, they never
// corrupt the file, and nothing ever runs repair or moves a database aside.

const child = resolve(import.meta.dirname, "__fixtures__/writer-child.ts");
const pkgDir = resolve(import.meta.dirname, "../..");
// node + the tsx CLI: node_modules/.bin/tsx is a .cmd shim on Windows, which spawn cannot start without a shell.
const tsx = process.execPath;
const tsxCli = resolve(pkgDir, "node_modules/tsx/dist/cli.mjs");
const winEnv = (home: string): Record<string, string> => ({ USERPROFILE: home, ...(process.env["SystemRoot"] ? { SystemRoot: process.env["SystemRoot"] } : {}) });
const env = (home: string) => ({ PATH: process.env["PATH"] ?? "", HOME: home, ...winEnv(home) });

function run(path: string, tag: string, rows: number, home: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise(done => {
    const p = spawn(tsx, [tsxCli, child, path, tag, String(rows)], { env: env(home), cwd: pkgDir });
    let out = "", err = "";
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { err += d; });
    p.on("error", error => done({ code: -1, out, err: `spawn failed: ${error.message}` }));
    p.on("close", code => done({ code, out, err }));
  });
}

describe("several processes on one database", () => {
  it("lose no row, keep integrity_check ok and never trigger repair, also through a symlinked file", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "0-stress-")));
    const real = join(dir, "0.db");
    const viaLink = join(dir, "link.db");
    try {
      new osecDB(real).close();
      symlinkSync(real, viaLink);
      const tags = ["a", "b", "c", "d", "e", "f"];
      const rows = 4;
      // Half the writers reach the file by its real name, half through the symlink.
      const results = await Promise.all(tags.map((tag, i) => run(i % 2 ? viaLink : real, tag, rows, dir)));
      for (const r of results) expect(r, r.err).toMatchObject({ code: 0 });

      const db = new osecDB(real);
      try {
        expect(db.listScans(1000)).toHaveLength(tags.length * rows);
        const findings = tags.flatMap(t => Array.from({ length: rows }, (_, i) => db.getFinding(`${t}-f-${i}`)));
        expect(findings.filter(Boolean)).toHaveLength(tags.length * rows);
      } finally { db.close(); }

      const raw = createShimmedDatabase(real);
      try {
        expect(raw.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(raw.pragma("foreign_key_check")).toEqual([]);
      } finally { raw.close(); }

      const left = readdirSync(dir);
      expect(left.filter(name => name.includes(".corrupt-"))).toEqual([]);
      expect(left.filter(name => name.includes(".repair.lock") || name.endsWith("-journal"))).toEqual([]);
      expect(left.filter(name => name.includes(".owner."))).toEqual([]);
      expect(existsSync(`${real}.lock`)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it("excludes a second writer that reaches the same file through a symlink", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "0-alias-")));
    const real = join(dir, "0.db");
    const viaLink = join(dir, "link.db");
    let first: osecDB | undefined;
    let second: osecDB | undefined;
    try {
      first = new osecDB(real);
      symlinkSync(real, viaLink);
      const raw = (first as unknown as { sqlite: { exec(sql: string): void } }).sqlite;
      raw.exec("BEGIN IMMEDIATE");
      // The lock directory must be the one of the real file, not of the link.
      expect(existsSync(`${real}.lock`)).toBe(true);
      expect(() => { second = new osecDB(viaLink); }).toThrow(/locked|in use/i);
      raw.exec("ROLLBACK");
    } finally {
      try { second?.close(); } catch { /* not opened */ }
      first?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
