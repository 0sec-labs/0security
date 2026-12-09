/**
 * Chooses which rows of a dataset run: by tag, the first n, or a seeded random sample. Pure and deterministic: the same rows, options and
 * seed always give the same rows, in file order. Order of steps: tag filter, then `first`, then `sample`.
 */
import { DatasetError } from "../history/dataset.js";
import type { EvalDatasetRow } from "./dataset-load.js";

export interface DatasetSelectOptions { filterTags?: readonly string[]; first?: number; sample?: number; seed?: number | string }

/** A small seeded generator (mulberry32) over a 32-bit hash of the seed. */
export function seededRandom(seed: number | string): () => number {
  let h = 2166136261;
  for (const ch of String(seed)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const count = (name: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 100_000)) throw new DatasetError(`${name} must be a whole number from 1 to 100000`);
};

export function selectRows<T extends EvalDatasetRow>(rows: readonly T[], options: DatasetSelectOptions = {}): T[] {
  count("--first", options.first); count("--sample", options.sample);
  let out = [...rows];
  const wanted = (options.filterTags ?? []).map(tag => tag.trim().toLowerCase()).filter(Boolean);
  if (wanted.length) out = out.filter(row => (row.tags ?? []).some(tag => wanted.includes(tag.toLowerCase())));
  if (options.first !== undefined) out = out.slice(0, options.first);
  if (options.sample !== undefined && options.sample < out.length) {
    const random = seededRandom(options.seed ?? 0);
    const order = out.map((_, i) => i);
    for (let i = 0; i < options.sample; i++) { const j = i + Math.floor(random() * (order.length - i)); [order[i], order[j]] = [order[j]!, order[i]!]; }
    out = order.slice(0, options.sample).sort((a, b) => a - b).map(i => out[i]!);
  }
  return out;
}
