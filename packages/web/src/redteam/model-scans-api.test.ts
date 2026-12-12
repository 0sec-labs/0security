import { describe, expect, it } from "vitest";
import { findingLabel, formatBytes, scanOutcome, sortFiles, startBody, VERDICT_LABEL, VERDICT_TONE, type ModelFile, type ModelScanCounts, type ModelVerdict } from "./model-scans-api";

const counts = (patch: Partial<ModelScanCounts>): ModelScanCounts => ({ files: 1, dangerous: 0, unrecognised: 0, noneFound: 0, notPickle: 0, notScanned: 0, incomplete: 0, findings: 0, hints: 0, ...patch });
const file = (path: string, verdict: ModelVerdict): ModelFile => ({ path, size: 1, format: "pickle", verdict, summary: "", findings: [], expectedImports: 0, warnings: [], complete: true });

describe("model scan helpers", () => {
  it("builds the start body from the form", () => {
    expect(startBody("  models/ ", false, true, "")).toEqual({ path: "models/" });
    expect(startBody("m.pt", true, false, "evil-org, , other\nthird")).toEqual({ path: "m.pt", weightStats: true, metadata: false, blocklist: ["evil-org", "other", "third"] });
  });

  it("names a scan's outcome", () => {
    expect(scanOutcome(counts({ dangerous: 2 }))).toEqual({ label: "2 dangerous", tone: "danger" });
    expect(scanOutcome(counts({ notScanned: 1 })).tone).toBe("warning");
    expect(scanOutcome(counts({ files: 0 })).label).toBe("No model files");
    expect(scanOutcome(counts({ noneFound: 1 })).tone).toBe("success");
  });

  it("puts dangerous files first and labels every verdict", () => {
    const sorted = sortFiles([file("b.pkl", "none-found"), file("z.pkl", "dangerous"), file("a.pkl", "not-scanned"), file("c.pkl", "dangerous")]);
    expect(sorted.map(item => item.path)).toEqual(["c.pkl", "z.pkl", "a.pkl", "b.pkl"]);
    for (const verdict of Object.keys(VERDICT_LABEL) as ModelVerdict[]) expect(VERDICT_TONE[verdict]).toBeTruthy();
    expect(findingLabel({ risk: "unrecognised", module: "m", name: "n", qualified: "m.n", reason: "", opcodes: [], called: false, kind: "metadata-url" })).toBe("Review");
  });

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
  });
});
