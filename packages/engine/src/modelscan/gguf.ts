/**
 * Reads the metadata of a GGUF file (the llama.cpp model format) far enough to pull out its chat templates:
 * `tokenizer.chat_template` and the named `tokenizer.chat_template.<name>` variants. Every other value is skipped
 * without being kept, so the token list of a large vocabulary costs a walk, not memory. Tensor data is never read.
 * Only little-endian files (all that llama.cpp writes by default) are read.
 */
import { Reader, ScanError, type Backing } from "./reader.js";

export interface GgufLimits {
  /** Most metadata entries read. */
  maxKeys: number;
  /** Most array items walked across all metadata, counting nested arrays. */
  maxArrayItems: number;
  /** Longest key name. */
  maxKeyBytes: number;
  /** Bytes of one chat template that are kept; the rest is skipped and reported. */
  maxTemplateBytes: number;
}
export const DEFAULT_GGUF_LIMITS: GgufLimits = { maxKeys: 100_000, maxArrayItems: 50_000_000, maxKeyBytes: 65_536, maxTemplateBytes: 4 * 1024 * 1024 };

export interface GgufTemplate { key: string; text: string; truncated: boolean }
export interface GgufMetadata {
  version: number;
  keys: number;
  templates: GgufTemplate[];
  /** Why the metadata walk stopped early, when it did. */
  stop?: { offset: number; message: string };
}

const FIXED_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const STRING = 8;
const ARRAY = 9;
const MAX_ARRAY_DEPTH = 4;
const TEMPLATE_KEY = /^tokenizer\.chat_template(?:\.[^\s]+)?$/;

export function readGgufTemplates(backing: Backing, limits: Partial<GgufLimits> = {}): GgufMetadata {
  const bounds = { ...DEFAULT_GGUF_LIMITS, ...limits };
  const reader = new Reader(backing);
  const result: GgufMetadata = { version: 0, keys: 0, templates: [] };
  try {
    if (reader.take(4).toString("latin1") !== "GGUF") throw new ScanError("malformed", "no GGUF signature", 0);
    const version = reader.uint(4);
    result.version = version;
    if (version > 0xffff && (version >>> 24) >= 1 && (version >>> 24) <= 3) throw new ScanError("malformed", "big-endian GGUF metadata is not read", 4);
    if (version < 1 || version > 3) throw new ScanError("malformed", `unknown GGUF version ${version}`, 4);
    // Version 1 used 32-bit counts and string lengths; later versions use 64-bit ones.
    const wide: 4 | 8 = version === 1 ? 4 : 8;
    reader.uint(wide); // tensor count
    const keys = reader.uint(wide);
    if (keys > bounds.maxKeys) throw new ScanError("limit", `declares ${keys} metadata entries, more than the limit of ${bounds.maxKeys}`, reader.position);
    let arrayItems = 0;
    const length = (): number => reader.uint(wide);
    const skipValue = (type: number, depth: number): void => {
      const fixed = FIXED_SIZE[type];
      if (fixed !== undefined) { reader.skip(fixed); return; }
      if (type === STRING) { reader.skip(length()); return; }
      if (type !== ARRAY) throw new ScanError("malformed", `unknown metadata value type ${type}`, reader.position);
      if (depth >= MAX_ARRAY_DEPTH) throw new ScanError("limit", "arrays nested deeper than any real file", reader.position);
      const itemType = reader.uint(4);
      const count = length();
      arrayItems += count;
      if (arrayItems > bounds.maxArrayItems) throw new ScanError("limit", `metadata arrays hold more than ${bounds.maxArrayItems} items`, reader.position);
      const itemSize = FIXED_SIZE[itemType];
      if (itemSize !== undefined) { reader.skip(count * itemSize); return; }
      for (let index = 0; index < count; index++) skipValue(itemType, depth + 1);
    };
    for (; result.keys < keys; result.keys++) {
      const keyLength = length();
      if (keyLength > bounds.maxKeyBytes) throw new ScanError("malformed", "a metadata key is longer than any real one", reader.position);
      const key = reader.take(keyLength).toString("utf8");
      const type = reader.uint(4);
      if (type !== STRING || !TEMPLATE_KEY.test(key)) { skipValue(type, 0); continue; }
      const size = length();
      const kept = Math.min(size, bounds.maxTemplateBytes);
      const text = reader.take(kept).toString("utf8");
      reader.skip(size - kept);
      result.templates.push({ key, text, truncated: kept < size });
    }
  } catch (error) {
    if (!(error instanceof ScanError)) throw error;
    result.stop = { offset: error.offset, message: error.message };
  }
  return result;
}
