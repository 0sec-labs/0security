import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportLogs, followLog, pickLog, runLogs, selectLines } from "./logs.js";

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "0-logs-"));
  cwd = mkdtempSync(join(tmpdir(), "0-logs-out-"));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); });

const OLD = "2026-01-01T00-00-00-000Z-eval-1.log";
const NEW = "2026-01-02T00-00-00-000Z-redteam-2.log";
function seed(): void {
  writeFileSync(join(dir, OLD), "a INFO old run\n");
  writeFileSync(join(dir, NEW), "a INFO start\na WARN request timeout\na INFO done\n");
}

/** Entry names and contents from an uncompressed ustar buffer. */
function untar(buffer: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  for (let at = 0; at + 512 <= buffer.length;) {
    const name = buffer.subarray(at, at + 100).toString("utf8").replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(buffer.subarray(at + 124, at + 136).toString("ascii"), 8);
    files.set(name, buffer.subarray(at + 512, at + 512 + size).toString("utf8"));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

describe("0 logs", () => {
  it("lists logs newest first", async () => {
    seed();
    const lines: string[] = [];
    await runLogs(undefined, { list: true }, { dir, out: (text) => lines.push(text) });
    expect(lines[0]).toContain(NEW);
    expect(lines[1]).toContain(OLD);
  });

  it("prints the newest log, filtered and trimmed", async () => {
    seed();
    const lines: string[] = [];
    await runLogs(undefined, { grep: "TIMEOUT" }, { dir, out: (text) => lines.push(text) });
    expect(lines).toEqual(["a WARN request timeout"]);
    expect(selectLines("1\n2\n3\n", { lines: 2 })).toEqual(["2", "3"]);
  });

  it("only accepts log names, never paths", () => {
    seed();
    expect(pickLog(dir, OLD).name).toBe(OLD);
    expect(() => pickLog(dir, `../${OLD}`)).toThrow(/not a path/);
    expect(() => pickLog(dir, "/etc/passwd")).toThrow(/not a path/);
  });

  it("explains an empty log folder and a bad pattern", async () => {
    await expect(runLogs(undefined, {}, { dir, out: () => {} })).rejects.toThrow(/No debug logs yet/);
    seed();
    await expect(runLogs(undefined, { grep: "(" }, { dir, out: () => {} })).rejects.toThrow(/--grep/);
  });

  it("follows appended lines", async () => {
    seed();
    const path = join(dir, NEW);
    const seen: string[] = [];
    const controller = new AbortController();
    const done = followLog(path, (line) => seen.push(line), { signal: controller.signal, from: readFileSync(path).length, intervalMs: 10 });
    appendFileSync(path, "a INFO later\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await done;
    expect(seen).toEqual(["a INFO later"]);
  });

  it("exports a tar.gz with every log, redacted again", () => {
    seed();
    writeFileSync(join(dir, OLD), "a INFO key=my-target-secret-value-1\n");
    const result = exportLogs({ output: "bundle.tar.gz" }, { dir, cwd, env: { TARGET_TOKEN: "my-target-secret-value-1" } });
    expect(result.path).toBe(join(cwd, "bundle.tar.gz"));
    const files = untar(gunzipSync(readFileSync(result.path)));
    expect([...files.keys()]).toEqual([NEW, OLD]);
    expect(files.get(NEW)).toContain("request timeout");
    expect(files.get(OLD)).not.toContain("my-target-secret-value-1");
    expect(() => exportLogs({ output: "bundle.tar.gz" }, { dir, cwd, env: {} })).toThrow(/--force/);
  });
});
