import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MODEL_SCANNER_IDS, planModelScan, scanModelFile, scanModelPath, selectModelScanners, selectModelScanPaths, UnknownScannerError } from "./index.js";

// os.system("echo x"), protocol 0: a dangerous pickle.
const evil = Buffer.from("cos\nsystem\n(S'echo x'\ntR.", "latin1");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-modelscan-controls-")); dirs.push(dir); return dir; };

describe("selectModelScanners", () => {
  it("runs every scanner by default and narrows with only and exclude", () => {
    expect(selectModelScanners()).toEqual([...MODEL_SCANNER_IDS]);
    expect(selectModelScanners(["onnx", "pickle"])).toEqual(["pickle", "onnx"]);
    expect(selectModelScanners([], ["pickle"])).not.toContain("pickle");
    expect(selectModelScanners(["pickle", "onnx"], ["onnx"])).toEqual(["pickle"]);
  });
  it("refuses unknown names and an empty result", () => {
    expect(() => selectModelScanners(["pickles"])).toThrow(UnknownScannerError);
    expect(() => selectModelScanners([], ["nope"])).toThrow(/Unknown scanner: nope/);
    expect(() => selectModelScanners(["pickle"], ["pickle"])).toThrow(/No scanner is left/);
  });
});

describe("scanner selection in a scan", () => {
  it("reports a pickle as not scanned, never clean, when the pickle scanner is off", () => {
    const dir = tmp();
    writeFileSync(join(dir, "model.pkl"), evil);
    expect(scanModelFile(join(dir, "model.pkl")).verdict).toBe("dangerous");
    const off = scanModelFile(join(dir, "model.pkl"), { scanners: selectModelScanners([], ["pickle"]) });
    expect(off.verdict).toBe("not-scanned");
    expect(off.summary).toMatch(/pickle scanner, which is turned off/);
  });
  it("turns metadata off like --no-metadata", () => {
    const dir = tmp();
    writeFileSync(join(dir, "model.pkl"), evil);
    writeFileSync(join(dir, "config.json"), "{}");
    expect(planModelScan(dir).files.map(file => file.shown)).toEqual(["config.json", "model.pkl"]);
    expect(planModelScan(dir, { scanners: selectModelScanners(["pickle"]) }).files.map(file => file.shown)).toEqual(["model.pkl"]);
  });
  it("leaves a plain zip unopened when the archive scanner is off", () => {
    const dir = tmp();
    // An empty zip: just the end-of-central-directory record.
    writeFileSync(join(dir, "bundle.zip"), Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]));
    const result = scanModelFile(join(dir, "bundle.zip"), { scanners: selectModelScanners([], ["archive"]) });
    expect(result.verdict).toBe("not-scanned");
    expect(result.summary).toMatch(/archive scanner/);
  });
});

describe("size and time limits", () => {
  it("does not open a file over maxFileBytes", () => {
    const dir = tmp();
    writeFileSync(join(dir, "model.pkl"), evil);
    const result = scanModelFile(join(dir, "model.pkl"), { maxFileBytes: 4 });
    expect(result.verdict).toBe("not-scanned");
    expect(result.summary).toMatch(/over the size limit of 4 bytes/);
    expect(scanModelFile(join(dir, "model.pkl"), { maxFileBytes: 1024 }).verdict).toBe("dangerous");
  });
  it("stops opening files once the deadline has passed", () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.pkl"), evil);
    writeFileSync(join(dir, "b.pkl"), evil);
    let clock = 0;
    const report = scanModelPath(dir, { deadline: 0 }, () => clock++);
    expect(report.files.map(file => file.verdict)).toEqual(["dangerous", "not-scanned"]);
    expect(report.files[1]!.summary).toMatch(/time limit/);
  });
});

describe("planModelScan", () => {
  it("lists what would be opened without reading it", () => {
    const dir = tmp();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "w.safetensors"), "x".repeat(10));
    writeFileSync(join(dir, "README.md"), "# repo");
    const plan = planModelScan(dir);
    expect(plan.files).toEqual([{ file: join(dir, "sub", "w.safetensors"), shown: "sub/w.safetensors", size: 10, role: "model" }]);
  });
});

describe("selectModelScanPaths", () => {
  it("keeps model files, metadata next to a model and folders; drops the rest and deleted paths", () => {
    const dir = tmp();
    mkdirSync(join(dir, "m"));
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "m", "model.pt"), evil);
    writeFileSync(join(dir, "m", "config.json"), "{}");
    writeFileSync(join(dir, "docs", "config.json"), "{}");
    writeFileSync(join(dir, "app.js"), "1");
    const picked = selectModelScanPaths([join(dir, "m", "model.pt"), join(dir, "m", "config.json"), join(dir, "docs", "config.json"), join(dir, "app.js"), join(dir, "gone.pkl"), join(dir, "docs"), join(dir, "m", "model.pt")]);
    expect(picked).toEqual([join(dir, "m", "model.pt"), join(dir, "m", "config.json"), join(dir, "docs")]);
  });
});

describe("modelScanCounts", () => {
  it("counts verdicts, incomplete files, findings and hints", async () => {
    const { modelScanCounts } = await import("./index.js");
    const dir = tmp();
    writeFileSync(join(dir, "bad.pkl"), evil);
    writeFileSync(join(dir, "notes.7z"), Buffer.from("377abcaf271c0004", "hex"));
    const report = scanModelPath(dir);
    const counts = modelScanCounts(report.files);
    expect(counts.files).toBe(2);
    expect(counts.dangerous).toBe(1);
    expect(counts.findings).toBeGreaterThanOrEqual(1);
    expect(counts.dangerous + counts.unrecognised + counts.noneFound + counts.notPickle + counts.notScanned).toBe(2);
    expect(modelScanCounts([])).toEqual({ files: 0, dangerous: 0, unrecognised: 0, noneFound: 0, notPickle: 0, notScanned: 0, incomplete: 0, findings: 0, hints: 0 });
  });
});
