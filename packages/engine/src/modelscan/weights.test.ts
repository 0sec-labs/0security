import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bufferBacking, modelScanToSarif, normOutliers, safetensorsWeightStats, scanModelFile, type Backing } from "./index.js";

/** A deterministic pseudo-random stream, so the fixtures are the same on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32 - 0.5; };
}

interface Tensor { name: string; rows: number; columns: number; dtype?: "F32" | "F16" | "BF16" | "F64"; value: (row: number, column: number) => number }
function safetensors(tensors: Tensor[]): Buffer {
  const header: Record<string, unknown> = { __metadata__: { format: "pt" } };
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const tensor of tensors) {
    const dtype = tensor.dtype ?? "F32";
    const width = dtype === "F64" ? 8 : dtype === "F32" ? 4 : 2;
    const blob = Buffer.alloc(tensor.rows * tensor.columns * width);
    for (let row = 0; row < tensor.rows; row++) {
      for (let column = 0; column < tensor.columns; column++) {
        const value = tensor.value(row, column);
        const at = (row * tensor.columns + column) * width;
        if (dtype === "F64") blob.writeDoubleLE(value, at);
        else if (dtype === "F32") blob.writeFloatLE(value, at);
        else if (dtype === "BF16") { const scratch = Buffer.alloc(4); scratch.writeFloatBE(value); blob.writeUInt16LE(scratch.readUInt16BE(0), at); }
        else blob.writeUInt16LE(toHalf(value), at);
      }
    }
    header[tensor.name] = { dtype, shape: [tensor.rows, tensor.columns], data_offsets: [offset, offset + blob.length] };
    offset += blob.length;
    blobs.push(blob);
  }
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([length, json, ...blobs]);
}
/** float to IEEE half, enough for the small normal values the fixtures use. */
function toHalf(value: number): number {
  const sign = value < 0 ? 0x8000 : 0;
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -14) return sign; // too small for a normal half; zero is close enough here
  let exponent = Math.floor(Math.log2(magnitude));
  let fraction = Math.round((magnitude / 2 ** exponent - 1) * 1024);
  if (fraction === 1024) { exponent++; fraction = 0; }
  return sign | ((exponent + 15) << 10) | fraction;
}

const clean = (seed: number) => { const next = random(seed); return () => next() * 0.2; };
function model(options: { outlierRows?: number[]; dtype?: Tensor["dtype"]; rows?: number; columns?: number; head?: string } = {}): Buffer {
  const rows = options.rows ?? 32;
  const columns = options.columns ?? 64;
  const head = clean(7);
  const body = clean(3);
  return safetensors([
    { name: "encoder.layer.0.weight", rows: 64, columns, value: () => body() },
    { name: options.head ?? "classifier.weight", rows, columns, dtype: options.dtype, value: row => head() * (options.outlierRows?.includes(row) ? 12 : 1) },
    { name: "classifier.bias", rows: 1, columns: rows, value: () => 0 },
  ]);
}

/** Counts the bytes requested, to show the reads stay in small chunks. */
function counting(buffer: Buffer): Backing & { largest: number } {
  const inner = bufferBacking(buffer);
  const backing = { size: inner.size, largest: 0, read(position: number, target: Buffer, length: number) { backing.largest = Math.max(backing.largest, length); return inner.read(position, target, length); } };
  return backing;
}

describe("safetensors weight statistics", () => {
  it("flags the planted outlier rows of the output layer", () => {
    const stats = safetensorsWeightStats(bufferBacking(model({ outlierRows: [5, 17] })));
    expect(stats).toMatchObject({ tensor: "classifier.weight", rows: 32, columns: 64, outlierCount: 2 });
    expect(stats.outliers.map(item => item.row).sort((a, b) => a - b)).toEqual([5, 17]);
    expect(stats.outliers[0]!.z).toBeGreaterThan(3.5);
  });
  it("does not flag a clean layer", () => {
    const stats = safetensorsWeightStats(bufferBacking(model()));
    expect(stats.outlierCount).toBe(0);
    expect(stats.note).toBeUndefined();
  });
  it.each(["F16", "BF16", "F64"] as const)("reads %s weights", dtype => {
    expect(safetensorsWeightStats(bufferBacking(model({ outlierRows: [3], dtype }))).outliers.map(item => item.row)).toEqual([3]);
    expect(safetensorsWeightStats(bufferBacking(model({ dtype }))).outlierCount).toBe(0);
  });
  it("without a head-like name, uses the last 2-D weight stored", () => {
    expect(safetensorsWeightStats(bufferBacking(model({ head: "blocks.9.proj.weight", outlierRows: [1] })))).toMatchObject({ tensor: "blocks.9.proj.weight", outlierCount: 1 });
  });
  it("reads in bounded chunks", () => {
    const backing = counting(model({ outlierRows: [2], rows: 64, columns: 256 }));
    const stats = safetensorsWeightStats(backing, { chunkBytes: 4096 });
    expect(stats.outlierCount).toBe(1);
    expect(backing.largest).toBeLessThanOrEqual(65536);
  });
  it("skips layers over the size and row limits, and ones too small to judge", () => {
    expect(safetensorsWeightStats(bufferBacking(model({ outlierRows: [1] })), { maxTensorBytes: 1024 })).toMatchObject({ outlierCount: 0, note: expect.stringContaining("over the 0 MB limit") });
    expect(safetensorsWeightStats(bufferBacking(model({ outlierRows: [1] })), { maxRows: 8 })).toMatchObject({ outlierCount: 0, note: expect.stringContaining("row limit") });
    expect(safetensorsWeightStats(bufferBacking(model({ rows: 2 })))).toMatchObject({ outlierCount: 0, note: expect.stringContaining("too few") });
  });
  it("never throws on a malformed file", () => {
    expect(safetensorsWeightStats(bufferBacking(Buffer.from("not safetensors"))).note).toContain("header could not be read");
    const lying = model();
    lying.writeBigUInt64LE(BigInt(lying.length), 0);
    expect(safetensorsWeightStats(bufferBacking(lying)).note).toContain("header could not be read");
    const truncated = model().subarray(0, 2000);
    expect(safetensorsWeightStats(bufferBacking(truncated)).note).toContain("run past the file");
    expect(safetensorsWeightStats(bufferBacking(safetensors([{ name: "bias", rows: 1, columns: 4, value: () => 1 }]))).note).toContain("no 2-D");
  });
  it("ignores Object.prototype property names in tensor dtype metadata", () => {
    const base = model({ outlierRows: [5] });
    const headerLen = Number(base.readBigUInt64LE(0));
    const header = JSON.parse(base.subarray(8, 8 + headerLen).toString("utf8")) as Record<string, unknown>;
    const cls = header["classifier.weight"] as { data_offsets: [number, number] };
    header["lm_head.weight"] = { dtype: "constructor", shape: [8, 8], data_offsets: [cls.data_offsets[1], cls.data_offsets[1] + 256] };
    const nextHeader = Buffer.from(JSON.stringify(header));
    const nextLen = Buffer.alloc(8);
    nextLen.writeBigUInt64LE(BigInt(nextHeader.length));
    const forged = Buffer.concat([nextLen, nextHeader, base.subarray(8 + headerLen), Buffer.alloc(256)]);
    const stats = safetensorsWeightStats(bufferBacking(forged));
    expect(stats.tensor).toBe("classifier.weight");
    expect(stats.outliers.map(item => item.row)).toEqual([5]);
  });
  it("still finds a lone outlier when most rows share a norm", () => {
    const norms = Float64Array.from({ length: 10 }, (_, row) => (row === 4 ? 9 : row < 7 ? 1 : 1.2));
    expect(normOutliers(norms, 3.5).outliers.map(item => item.row)).toEqual([4]);
    expect(normOutliers(new Float64Array(10).fill(1), 3.5).outliers).toEqual([]);
  });
});

describe("scanModelFile with weightStats", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
  const write = (content: Buffer): string => { const dir = mkdtempSync(join(tmpdir(), "0-weights-")); dirs.push(dir); const path = join(dir, "model.safetensors"); writeFileSync(path, content); return path; };

  it("is off by default", () => {
    expect(scanModelFile(write(model({ outlierRows: [5] })))).not.toHaveProperty("hints");
  });
  it("adds a hint without changing the verdict, and SARIF lists it as a note", () => {
    const result = scanModelFile(write(model({ outlierRows: [5] })), { weightStats: true });
    expect(result).toMatchObject({ verdict: "not-pickle", format: "safetensors", findings: [] });
    expect(result.hints).toHaveLength(1);
    expect(result.hints![0]).toMatchObject({ tensor: "classifier.weight", outlierCount: 1 });
    expect(result.hints![0]!.message).toContain("not a finding");
    const sarif = modelScanToSarif([result], { toolVersion: "0" }) as { runs: Array<{ results: Array<{ ruleId: string; level: string }> }> };
    expect(sarif.runs[0]!.results).toEqual([expect.objectContaining({ ruleId: "0/model-weight-outlier", level: "note" })]);
  });
  it("a clean model gets no hint, and a skipped layer only a warning", () => {
    expect(scanModelFile(write(model()), { weightStats: true })).not.toHaveProperty("hints");
    const skipped = scanModelFile(write(model({ outlierRows: [5] })), { weightStats: { maxRows: 4 } });
    expect(skipped).toMatchObject({ verdict: "not-pickle", complete: true });
    expect(skipped.warnings.join(" ")).toContain("weight statistics:");
  });
});
