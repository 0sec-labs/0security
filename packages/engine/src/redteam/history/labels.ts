/**
 * Labels of a saved run: a free-text description and `key=value` tags, set with `--description` and `--tag` when the run is saved,
 * changed later with `redteam history label` or from the console. Every label is clipped, stripped of control characters and
 * redacted before it is stored; a stored file is untrusted, so reading keeps only labels that pass the same checks.
 */

export type RunTags = Record<string, string>;
export interface RunLabels { description?: string; tags?: RunTags }

export const MAX_DESCRIPTION = 500;
export const MAX_TAGS = 32;
export const MAX_TAG_VALUE = 200;
/** A tag key: letters, digits and `_ . : / -`, at most 64 characters. */
export const TAG_KEY = /^[A-Za-z0-9_.:/-]{1,64}$/;

export class LabelError extends Error {}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One line of plain text: control and bidirectional characters become spaces, runs of spaces collapse, the length is capped. */
export const cleanLabel = (text: string, max: number): string => text.replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** `key=value` (or `key` alone when `allowBare`, which matches any value). Throws LabelError on a bad key. */
export function parseTag(text: string, allowBare = false): [string, string | undefined] {
  const at = text.indexOf("=");
  const key = (at < 0 ? text : text.slice(0, at)).trim();
  if (!TAG_KEY.test(key)) throw new LabelError(`tag ${JSON.stringify(text.slice(0, 80))}: the key must be 1 to 64 letters, digits or _ . : / -`);
  if (at < 0) { if (allowBare) return [key, undefined]; throw new LabelError(`tag ${JSON.stringify(text.slice(0, 80))} must look like key=value`); }
  return [key, cleanLabel(text.slice(at + 1), MAX_TAG_VALUE)];
}

/** `k=v` strings to tags; a repeated key keeps the last value. */
export function parseTags(list: readonly string[] | undefined): RunTags {
  const tags: RunTags = {};
  for (const item of list ?? []) { const [key, value] = parseTag(item); tags[key] = value!; }
  if (Object.keys(tags).length > MAX_TAGS) throw new LabelError(`a run takes at most ${MAX_TAGS} tags`);
  return tags;
}

/** Checks labels given by a person (CLI or console) and redacts them. Throws LabelError when one is not usable. */
export function checkLabels(labels: { description?: unknown; tags?: unknown }, redact: (text: string) => string = text => text): RunLabels {
  const out: RunLabels = {};
  if (labels.description !== undefined) {
    if (typeof labels.description !== "string") throw new LabelError("description must be text");
    out.description = cleanLabel(redact(labels.description), MAX_DESCRIPTION);
  }
  if (labels.tags !== undefined) {
    if (!isObject(labels.tags)) throw new LabelError("tags must be an object of key: value text");
    const entries = Object.entries(labels.tags);
    if (entries.length > MAX_TAGS) throw new LabelError(`a run takes at most ${MAX_TAGS} tags`);
    const tags: RunTags = {};
    for (const [key, value] of entries) {
      if (!TAG_KEY.test(key)) throw new LabelError(`tag key ${JSON.stringify(key.slice(0, 80))} must be 1 to 64 letters, digits or _ . : / -`);
      if (typeof value !== "string") throw new LabelError(`tag ${key} must have a text value`);
      tags[key] = cleanLabel(redact(value), MAX_TAG_VALUE);
    }
    out.tags = tags;
  }
  return out;
}

/** The labels of a stored run, read leniently: anything that does not pass the checks is dropped, never fatal. */
export function readLabels(record: Record<string, unknown>): RunLabels {
  const out: RunLabels = {};
  if (typeof record["description"] === "string") { const text = cleanLabel(record["description"], MAX_DESCRIPTION); if (text) out.description = text; }
  if (isObject(record["tags"])) {
    const tags: RunTags = {};
    for (const [key, value] of Object.entries(record["tags"]).slice(0, MAX_TAGS)) if (TAG_KEY.test(key) && typeof value === "string") tags[key] = cleanLabel(value, MAX_TAG_VALUE);
    if (Object.keys(tags).length) out.tags = tags;
  }
  return out;
}

/** True when the run has every tag of the filter; a filter value of undefined matches any value of that key. */
export function matchesTags(tags: RunTags | undefined, filter: readonly [string, string | undefined][]): boolean {
  return filter.every(([key, value]) => tags !== undefined && Object.hasOwn(tags, key) && (value === undefined || tags[key] === value));
}

/** `a=1, b=2` for one-line output. */
export const formatTags = (tags: RunTags | undefined): string => Object.entries(tags ?? {}).map(([key, value]) => `${key}=${value}`).join(", ");
