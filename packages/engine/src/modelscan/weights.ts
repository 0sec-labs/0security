/**
 * An opt-in, low-confidence look at a safetensors model's output layer. A backdoored classifier often has a few output
 * rows (one per class or token) whose weights are much larger than the rest, because the trigger has to win against
 * every normal input. This reads the final layer's weight matrix in chunks, computes each row's L2 norm and flags rows
 * whose norm is far above the others (a robust z-score on the median and median absolute deviation, and at least 1.5 times the median).
 *
 * It is a hint for review, never a verdict: healthy models have outlier rows too (padding or special tokens, rare
 * classes), and a careful attacker can avoid them. Memory stays bounded: one read chunk plus one number per row, and
 * the tensor and row count are capped.
 */
import { readExact, type Backing } from "./reader.js";

export interface WeightStatsLimits {
  /** Largest final-layer tensor read, in bytes. Default 512 MB. */
  maxTensorBytes: number;
  /** Most rows (output units) analysed; a bigger layer is skipped. Default 1,000,000. */
  maxRows: number;
  /** Fewest rows for the statistics to mean anything. Default 4. */
  minRows: number;
  /** Robust z-score above which a row's norm is an outlier. Default 3.5. */
  zThreshold: number;
  /**
   * A row is only an outlier when its norm is also at least this many times the median. A layer whose norms are all
   * nearly equal has a tiny spread, and the z-score alone would flag ordinary noise. Default 1.5.
   */
  minRatio: number;
  /** Bytes read per chunk. Default 1 MB. */
  chunkBytes: number;
}
export const DEFAULT_WEIGHT_STATS_LIMITS: WeightStatsLimits = { maxTensorBytes: 512 * 1024 * 1024, maxRows: 1_000_000, minRows: 4, zThreshold: 3.5, minRatio: 1.5, chunkBytes: 1024 * 1024 };

export interface WeightOutlier { row: number; norm: number; z: number }
export interface WeightStats {
  /** The tensor that was analysed, when one was. */
  tensor?: string;
  rows?: number;
  columns?: number;
  medianNorm?: number;
  /** Rows whose norm is an outlier, largest z first, at most ten. */
  outliers: WeightOutlier[];
  /** Total outlier rows, when there are more than are listed. */
  outlierCount: number;
  /** Why nothing was analysed, or a limit that cut the analysis short. */
  note?: string;
}

interface TensorInfo { name: string; dtype: string; shape: number[]; begin: number; end: number }
const DTYPE_BYTES = new Map<string, number>([["F64", 8], ["F32", 4], ["F16", 2], ["BF16", 2]]);
/** Names that usually mark a model's output layer. */
const HEAD_NAME = /(?:^|[._])(?:lm_head|classifier|head|score|logits|output|out_proj|fc|cls)(?:[._]|$)/i;
const MAX_LISTED = 10;

function readHeader(backing: Backing): { tensors: TensorInfo[]; dataStart: number } | undefined {
  if (backing.size < 9) return undefined;
  const length = Number(readExact(backing, 0, 8).readBigUInt64LE(0));
  if (!Number.isSafeInteger(length) || length <= 0 || 8 + length > backing.size || length > 104_857_600) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(readExact(backing, 8, length).toString("utf8")); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const tensors: TensorInfo[] = [];
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (name === "__metadata__" || !value || typeof value !== "object") continue;
    const entry = value as { dtype?: unknown; shape?: unknown; data_offsets?: unknown };
    if (typeof entry.dtype !== "string" || !Array.isArray(entry.shape) || !Array.isArray(entry.data_offsets) || entry.data_offsets.length !== 2) continue;
    const shape = entry.shape.filter((item): item is number => Number.isSafeInteger(item) && item >= 0);
    const [begin, end] = entry.data_offsets;
    if (shape.length !== entry.shape.length || !Number.isSafeInteger(begin) || !Number.isSafeInteger(end)) continue;
    tensors.push({ name, dtype: entry.dtype, shape, begin: begin as number, end: end as number });
  }
  return { tensors, dataStart: 8 + length };
}

/** The output layer: a 2-D float weight whose name looks like a head, else the last 2-D float weight stored. */
function pickFinalLayer(tensors: TensorInfo[]): TensorInfo | undefined {
  const matrices = tensors.filter(tensor => tensor.shape.length === 2 && DTYPE_BYTES.has(tensor.dtype) && /weight$/i.test(tensor.name) && tensor.shape[0]! > 0 && tensor.shape[1]! > 0);
  const byOffset = (a: TensorInfo, b: TensorInfo): number => b.begin - a.begin;
  return matrices.filter(tensor => HEAD_NAME.test(tensor.name)).sort(byOffset)[0] ?? matrices.sort(byOffset)[0];
}

function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}
const bf16 = new DataView(new ArrayBuffer(4));
function bfloatToFloat(bits: number): number { bf16.setUint32(0, bits << 16); return bf16.getFloat32(0); }

function decoder(dtype: string): (chunk: Buffer, offset: number) => number {
  if (dtype === "F64") return (chunk, offset) => chunk.readDoubleLE(offset);
  if (dtype === "F32") return (chunk, offset) => chunk.readFloatLE(offset);
  if (dtype === "F16") return (chunk, offset) => halfToFloat(chunk.readUInt16LE(offset));
  return (chunk, offset) => bfloatToFloat(chunk.readUInt16LE(offset));
}

function median(sorted: Float64Array): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Robust z-scores of the row norms; only rows far above the rest are returned. */
export function normOutliers(norms: Float64Array, zThreshold: number, minRatio = DEFAULT_WEIGHT_STATS_LIMITS.minRatio): { median: number; outliers: WeightOutlier[] } {
  const sorted = Float64Array.from(norms).sort();
  const middle = median(sorted);
  const deviations = Float64Array.from(norms, norm => Math.abs(norm - middle)).sort();
  let scale = median(deviations) / 0.6745;
  if (!(scale > 0)) {
    // More than half the rows share one norm; fall back to the mean absolute deviation so a lone outlier still shows.
    let total = 0;
    for (const value of deviations) total += value;
    scale = (total / deviations.length) * 1.2533;
  }
  const outliers: WeightOutlier[] = [];
  if (!(scale > 0)) return { median: middle, outliers };
  norms.forEach((norm, row) => {
    const z = (norm - middle) / scale;
    if (z > zThreshold && norm >= middle * minRatio) outliers.push({ row, norm, z });
  });
  return { median: middle, outliers: outliers.sort((a, b) => b.z - a.z) };
}

/** Analyse the final layer of a safetensors file. Never throws for a malformed file; `note` says what was skipped. */
export function safetensorsWeightStats(backing: Backing, limits: Partial<WeightStatsLimits> = {}): WeightStats {
  const options = { ...DEFAULT_WEIGHT_STATS_LIMITS, ...limits };
  const empty = (note: string): WeightStats => ({ outliers: [], outlierCount: 0, note });
  let header;
  try { header = readHeader(backing); } catch { header = undefined; }
  if (!header) return empty("the safetensors header could not be read");
  const tensor = pickFinalLayer(header.tensors);
  if (!tensor) return empty("no 2-D floating-point weight matrix to analyse");
  const [rows, columns] = tensor.shape as [number, number];
  const width = DTYPE_BYTES.get(tensor.dtype);
  if (!width) return empty("no supported 2-D floating-point weight matrix to analyse");
  const bytes = rows * columns * width;
  const described = { tensor: tensor.name, rows, columns };
  if (!Number.isSafeInteger(bytes) || tensor.end - tensor.begin !== bytes || tensor.begin < 0 || header.dataStart + tensor.end > backing.size) return { ...described, ...empty(`the offsets of '${tensor.name}' do not match its shape or run past the file`) };
  if (rows < options.minRows) return { ...described, ...empty(`'${tensor.name}' has ${rows} row${rows === 1 ? "" : "s"}, too few for the statistics to mean anything`) };
  if (rows > options.maxRows) return { ...described, ...empty(`'${tensor.name}' has ${rows} rows, over the ${options.maxRows} row limit`) };
  if (bytes > options.maxTensorBytes) return { ...described, ...empty(`'${tensor.name}' is ${Math.floor(bytes / 1048576)} MB, over the ${Math.floor(options.maxTensorBytes / 1048576)} MB limit`) };

  const decode = decoder(tensor.dtype);
  const sums = new Float64Array(rows);
  const rowBytes = columns * width;
  const chunkBytes = Math.max(width, Math.floor(Math.max(options.chunkBytes, width) / width) * width);
  const start = header.dataStart + tensor.begin;
  let nonFinite = false;
  try {
    for (let done = 0; done < bytes;) {
      const chunk = readExact(backing, start + done, Math.min(chunkBytes, bytes - done));
      for (let offset = 0; offset < chunk.length; offset += width) {
        const value = decode(chunk, offset);
        const row = Math.floor((done + offset) / rowBytes);
        if (Number.isFinite(value)) sums[row]! += value * value; else nonFinite = true;
      }
      done += chunk.length;
    }
  } catch {
    return { ...described, ...empty(`the data of '${tensor.name}' could not be read`) };
  }
  const norms = sums.map(Math.sqrt);
  const result = normOutliers(norms, options.zThreshold, options.minRatio);
  return {
    ...described,
    medianNorm: result.median,
    outliers: result.outliers.slice(0, MAX_LISTED),
    outlierCount: result.outliers.length,
    ...(nonFinite ? { note: `'${tensor.name}' holds NaN or infinite values, which were left out` } : {}),
  };
}
