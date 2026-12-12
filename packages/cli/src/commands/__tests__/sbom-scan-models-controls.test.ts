import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsageError } from "../output.js";
import { parseSize, readPathList, registerSbomCommand, runScanModels, runScanModelsCommand, runScanModelsSource, type SbomDeps } from "../sbom.js";

const evil = "cos\nsystem\n(S'echo x'\ntR.";
const dirs: string[] = [];
afterEach(() => { process.exitCode = undefined; dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "0-scanmodels-")); dirs.push(dir);
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), content); }
  return dir;
};
const io = (extra: Partial<SbomDeps> = {}) => {
  const out: string[] = []; const err: string[] = []; const written: Record<string, string> = {};
  return { out, err, written, deps: { out: (t: string) => out.push(t), err: (t: string) => err.push(t), write: (p: string, t: string) => { written[p] = t; }, read: (p: string) => { if (!(p in written)) throw new Error("missing"); return written[p]!; }, ...extra } as SbomDeps };
};

describe("scan-models -o/--output", () => {
  it("writes the result to the file instead of stdout", () => {
    const dir = project({ "evil.pkl": evil });
    const run = io();
    expect(runScanModels(dir, { format: "sarif", output: join(dir, "out.sarif") }, run.deps)).toBe(1);
    expect(run.out).toEqual([]);
    expect(JSON.parse(run.written[join(dir, "out.sarif")]!).runs[0].results).toHaveLength(1);
    expect(run.err.join("\n")).toContain("Wrote");
  });
});

describe("scan-models --strict", () => {
  it("fails on a file that could not be scanned or has unrecognised imports, and passes otherwise", () => {
    const unknown = project({ "x.pkl": "not a pickle at all" });
    expect(runScanModels(unknown, {}, io().deps)).toBe(0);
    const run = io();
    expect(runScanModels(unknown, { strict: true }, run.deps)).toBe(1);
    expect(run.err.join("\n")).toContain("--strict: 1 file not fully scanned");
    const custom = project({ "c.pkl": "cmycompany.layers\nThing\n)R." });
    expect(runScanModels(custom, {}, io().deps)).toBe(0);
    expect(runScanModels(custom, { strict: true }, io().deps)).toBe(1);
    expect(runScanModels(project({ "ok.pkl": "N." }), { strict: true }, io().deps)).toBe(0);
  });
});

describe("scan-models --max-size", () => {
  it("parses sizes with and without units", () => {
    expect(parseSize("500MB")).toBe(500 * 1024 ** 2);
    expect(parseSize("2gb")).toBe(2 * 1024 ** 3);
    expect(parseSize("10b")).toBe(10);
    expect(parseSize("1.5")).toBe(Math.floor(1.5 * 1024 ** 2));
    for (const bad of ["0", "-1MB", "lots", "5PB"]) expect(() => parseSize(bad)).toThrow(UsageError);
  });
  it("does not open a larger file, so a dangerous one is not reported (and --strict fails)", () => {
    const dir = project({ "evil.pkl": evil });
    const run = io();
    expect(runScanModels(dir, { maxSize: "4b" }, run.deps)).toBe(0);
    expect(run.out.join("")).toContain("over the size limit of 4 bytes");
    expect(runScanModels(dir, { maxSize: "4b", strict: true }, io().deps)).toBe(1);
  });
});

describe("scan-models --timeout", () => {
  it("rejects a bad value", () => {
    expect(() => runScanModels(project({ "a.pkl": "N." }), { timeout: "0" }, io().deps)).toThrow("--timeout");
    expect(() => runScanModels(project({ "a.pkl": "N." }), { timeout: "soon" }, io().deps)).toThrow("--timeout");
  });
  it("reports files after the deadline as not scanned", () => {
    const dir = project({ "a.pkl": evil, "b.pkl": evil });
    const run = io();
    expect(runScanModels(dir, { format: "json" }, run.deps, { deadline: Date.now() - 1 })).toBe(0);
    expect(JSON.parse(run.out.join("")).files.map((file: { verdict: string }) => file.verdict)).toEqual(["not-scanned", "not-scanned"]);
    expect(run.err.join("\n")).toContain("reached --timeout: 2 files not opened");
    expect(runScanModels(dir, { timeout: "600" }, io().deps)).toBe(1);
  });
});

describe("scan-models --dry-run", () => {
  it("lists files and sizes without reading them", () => {
    const dir = project({ "m/evil.pkl": evil, "m/config.json": "{}", "README.md": "# repo" });
    const run = io();
    expect(runScanModels(dir, { dryRun: true, maxSize: "10b" }, run.deps)).toBe(0);
    expect(run.out.join("")).toBe(`m/config.json  2 bytes  metadata\nm/evil.pkl  ${evil.length} bytes  model  (over --max-size: would not be opened)\n`);
    expect(run.err.join("\n")).toContain("2 files would be scanned");
    const json = io();
    runScanModels(dir, { dryRun: true, format: "json" }, json.deps);
    expect(JSON.parse(json.out.join("")).files.map((file: { path: string }) => file.path)).toEqual(["m/config.json", "m/evil.pkl"]);
    expect(() => runScanModels(dir, { dryRun: true, format: "sarif" }, io().deps)).toThrow("--dry-run");
  });
  it("does not contact a remote source", async () => {
    const fetch = vi.fn();
    const run = io({ fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await runScanModelsSource("hf://org/model", { remote: true, dryRun: true }, run.deps)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(run.err.join("\n")).toContain("would be downloaded");
  });
});

describe("scan-models --scanners, --exclude-scanners and --list-scanners", () => {
  it("lists the scanners as text and JSON", async () => {
    const text = io();
    expect(await runScanModelsCommand([], { listScanners: true }, text.deps)).toBe(0);
    expect(text.out.join("")).toMatch(/^pickle\s+Pickle streams/m);
    const json = io();
    await runScanModelsCommand([], { listScanners: true, format: "json" }, json.deps);
    expect(JSON.parse(json.out.join("")).map((item: { id: string }) => item.id)).toContain("onnx");
  });
  it("runs only the chosen scanners; a file that needs another is not scanned", () => {
    const dir = project({ "evil.pkl": evil });
    expect(runScanModels(dir, { scanners: ["onnx"] }, io().deps)).toBe(0);
    expect(runScanModels(dir, { scanners: ["onnx"], strict: true }, io().deps)).toBe(1);
    expect(runScanModels(dir, { scanners: ["pickle"] }, io().deps)).toBe(1);
    const run = io();
    expect(runScanModels(dir, { excludeScanners: ["pickle"] }, run.deps)).toBe(0);
    expect(run.out.join("")).toContain("needs the pickle scanner, which is turned off");
  });
  it("rejects unknown names and an empty selection", () => {
    const dir = project({ "a.pkl": "N." });
    expect(() => runScanModels(dir, { scanners: ["pickel"] }, io().deps)).toThrow(/Unknown scanner: pickel/);
    expect(() => runScanModels(dir, { scanners: ["pickle"], excludeScanners: ["pickle"] }, io().deps)).toThrow(/No scanner is left/);
  });
});

describe("scan-models with several paths, --only-model-files and --paths-from", () => {
  it("scans several paths and shows each file relative to the working folder", () => {
    const dir = project({ "a/evil.pkl": evil, "b/ok.pkl": "N." });
    const run = io();
    const cwd = process.cwd();
    expect(runScanModels([join(dir, "a", "evil.pkl"), join(dir, "b")], { format: "json" }, run.deps)).toBe(1);
    const report = JSON.parse(run.out.join(""));
    const shown = (path: string) => { const rel = relative(cwd, path); return (rel && !rel.startsWith("..") ? rel : path).split("\\").join("/"); };
    expect(report.files.map((file: { path: string }) => file.path)).toEqual([shown(join(dir, "a", "evil.pkl")), shown(join(dir, "b", "ok.pkl"))]);
    expect(report.roots).toHaveLength(2);
  });
  it("--only-model-files skips other files and deleted paths", async () => {
    const dir = project({ "m/evil.pkl": evil, "src/app.js": "1" });
    const run = io();
    expect(await runScanModelsCommand([join(dir, "src/app.js"), join(dir, "m/evil.pkl"), join(dir, "gone.pt")], { onlyModelFiles: true }, run.deps)).toBe(1);
    expect(run.err.join("\n")).toContain("1 path of 3 given is a model file or folder");
    const none = io();
    expect(await runScanModelsCommand([join(dir, "src/app.js")], { onlyModelFiles: true, format: "sarif" }, none.deps)).toBe(0);
    expect(JSON.parse(none.out.join("")).runs[0].results).toEqual([]);
  });
  it("--paths-from reads newline or NUL separated lists", async () => {
    expect(readPathList("a.pkl\r\nb.pt\n\n")).toEqual(["a.pkl", "b.pt"]);
    expect(readPathList("a.pkl\0b.pt\0")).toEqual(["a.pkl", "b.pt"]);
    const dir = project({ "m/evil.pkl": evil, "README.md": "x" });
    const run = io();
    run.written[join(dir, "changed.txt")] = `${join(dir, "m/evil.pkl")}\0${join(dir, "README.md")}\0`;
    expect(await runScanModelsCommand([], { pathsFrom: join(dir, "changed.txt") }, run.deps)).toBe(1);
    await expect(runScanModelsCommand([], { pathsFrom: join(dir, "missing.txt") }, io().deps)).rejects.toThrow("--paths-from");
  });
  it("needs a path, a list or --list-scanners, and one remote source at a time", async () => {
    await expect(runScanModelsCommand([], {}, io().deps)).rejects.toThrow("Give a model file");
    const dir = project({ "a.pkl": "N." });
    await expect(runScanModelsCommand([join(dir, "a.pkl"), "hf://org/model"], { remote: true }, io().deps)).rejects.toThrow("one remote source at a time");
  });
});

describe("scan-models command line", () => {
  it("parses the new options", async () => {
    const program = new Command().exitOverride();
    const run = io();
    registerSbomCommand(program, run.deps);
    await program.parseAsync(["node", "0", "sbom", "scan-models", "--list-scanners"]);
    expect(run.out.join("")).toContain("chat-template");
    const dir = project({ "evil.pkl": evil });
    await program.parseAsync(["node", "0", "sbom", "scan-models", dir, "--exclude-scanners", "pickle,onnx", "--strict", "--max-size", "1GB", "--timeout", "60", "-o", join(dir, "r.json"), "--format", "json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(run.written[join(dir, "r.json")]!).files[0].verdict).toBe("not-scanned");
  });
});
