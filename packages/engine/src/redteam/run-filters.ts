/**
 * Run filters shared by `redteam evals` and `redteam run --config`: `--shard i/n` and `--filter-range a:b` cut a list in its stable order,
 * `--filter-metadata k=v` matches metadata (OR within one flag, AND across flags) and the regex filters (`--filter-targets`,
 * `--filter-prompts`) go through the same safe-subset checker as the `regex` assertion. Pure functions: the CLI picks the lists.
 */
import { regexProblem } from "./prompt-eval/schema.js";

export class RunFilterError extends Error {}

export interface Shard { index: number; count: number }
export const MAX_SHARDS = 1000;

/** Parses `i/n` with 1 <= i <= n (1-based, as CI matrices count). */
export function parseShard(raw: string): Shard {
  const match = /^\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*$/.exec(raw);
  if (!match) throw new RunFilterError("--shard must look like i/n, such as 1/4 (shard 1 of 4)");
  const index = Number(match[1]), count = Number(match[2]);
  if (count < 1 || count > MAX_SHARDS) throw new RunFilterError(`--shard: n must be from 1 to ${MAX_SHARDS}`);
  if (index < 1 || index > count) throw new RunFilterError(`--shard: i must be from 1 to ${count}`);
  return { index, count };
}

/** Shard i of n: a contiguous slice, so the n shards partition the list with no overlap and no gap, and differ in size by at most one. */
export function shardItems<T>(items: readonly T[], shard: Shard): T[] {
  const start = Math.floor(((shard.index - 1) * items.length) / shard.count);
  const end = Math.floor((shard.index * items.length) / shard.count);
  return items.slice(start, end);
}

export interface RunRange { start: number; end?: number }

/** Parses `a:b` (zero-based, end exclusive); either side may be empty, not both. */
export function parseRange(raw: string): RunRange {
  const match = /^\s*(\d{0,9})\s*:\s*(\d{0,9})\s*$/.exec(raw);
  if (!match || (match[1] === "" && match[2] === "")) throw new RunFilterError("--filter-range must look like a:b with zero-based positions, end not included, such as 0:10 or 10: ");
  const start = match[1] === "" ? 0 : Number(match[1]);
  const end = match[2] === "" ? undefined : Number(match[2]);
  if (end !== undefined && start > end) throw new RunFilterError("--filter-range: the start must not be after the end");
  return end === undefined ? { start } : { start, end };
}

export const rangeItems = <T>(items: readonly T[], range: RunRange): T[] => items.slice(range.start, range.end);

/** One `--filter-metadata` flag: a key and the values any of which may match. */
export interface MetadataFilter { key: string; values: string[] }

/** Parses `key=value` or `key=a,b` (OR within the flag). `\,` is a literal comma inside a value. */
export function parseMetadataFilter(raw: string): MetadataFilter {
  const at = raw.indexOf("=");
  const key = at < 0 ? "" : raw.slice(0, at).trim();
  if (!key) throw new RunFilterError("--filter-metadata must look like key=value (several values: key=a,b)");
  const values: string[] = [""];
  const text = raw.slice(at + 1);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === ",") { values[values.length - 1] += ","; i++; }
    else if (text[i] === ",") values.push("");
    else values[values.length - 1] += text[i];
  }
  const kept = values.map(value => value.trim()).filter(Boolean);
  if (!kept.length) throw new RunFilterError(`--filter-metadata ${key}= has no value`);
  return { key, values: kept };
}

/** True when every filter matches: the key is present and its value equals one of the filter's values (case-insensitive). */
export function matchesMetadata(metadata: Readonly<Record<string, string | readonly string[]>> | undefined, filters: readonly MetadataFilter[]): boolean {
  if (!filters.length) return true;
  if (!metadata) return false;
  return filters.every(filter => {
    if (!Object.prototype.hasOwnProperty.call(metadata, filter.key)) return false;
    const raw = metadata[filter.key];
    const have = (Array.isArray(raw) ? raw : [raw]).map(value => String(value).toLowerCase());
    return filter.values.some(value => have.includes(value.toLowerCase()));
  });
}

/** Compiles a filter regex (case-insensitive) after the safe-subset check. `flag` names the option in the error. */
export function compileFilterRegex(flag: string, pattern: string): RegExp {
  const problem = regexProblem(pattern);
  if (problem) throw new RunFilterError(`${flag} ${problem}`);
  try { return new RegExp(pattern, "i"); } catch { throw new RunFilterError(`${flag} is not a valid regular expression`); }
}

/** Splits a repeatable, comma separated list option into trimmed, non-empty entries. */
export const listOption = (values: readonly string[] | string | undefined): string[] =>
  (values === undefined ? [] : Array.isArray(values) ? values : [values]).flatMap(value => String(value).split(",")).map(value => value.trim()).filter(Boolean);
