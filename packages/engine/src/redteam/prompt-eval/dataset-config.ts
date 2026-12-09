/**
 * The optional `evals.datasets:` block: dataset-wide settings for the files that cases name with `dataset:`. Kept apart from schema.ts;
 * the assertion validator is passed in so the two files do not import each other.
 *
 *   evals:
 *     datasets:
 *       allowRemote: false          # true lets a case name an https:// or hf:// dataset (opt-in egress)
 *       expectedColumns: [expected, ideal, reference]
 *       assert: [{ type: contains, value: "{{expected}}" }]   # applies to every row of every dataset case
 *       sha256: { "https://example.com/d.csv": "<64 hex>" }  # pins a remote dataset; verified before use
 */
import type { EvalAssertion } from "./schema.js";

export interface DatasetsConfig {
  allowRemote: boolean;
  expectedColumns: string[];
  assert: EvalAssertion[];
  sha256: Record<string, string>;
}

export const DEFAULT_EXPECTED_COLUMNS = ["expected", "ideal", "reference"] as const;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type AssertionValidator = (problems: string[], raw: unknown, path: string) => EvalAssertion | undefined;

export function validateDatasetsConfig(raw: unknown, problems: string[], validateAssertion: AssertionValidator, maxAssertions: number): DatasetsConfig | undefined {
  const before = problems.length;
  if (!isObject(raw)) { problems.push("evals.datasets: must be a mapping"); return undefined; }
  for (const key of Object.keys(raw)) if (!["allowRemote", "expectedColumns", "assert", "sha256"].includes(key)) problems.push(`evals.datasets.${key.slice(0, 40)}: unknown key (allowed here: allowRemote, expectedColumns, assert, sha256)`);
  if (raw["allowRemote"] !== undefined && typeof raw["allowRemote"] !== "boolean") problems.push("evals.datasets.allowRemote: must be true or false");
  let expectedColumns: string[] = [...DEFAULT_EXPECTED_COLUMNS];
  if (raw["expectedColumns"] !== undefined) {
    const value = raw["expectedColumns"];
    if (!Array.isArray(value) || !value.length || value.length > 10 || value.some(name => typeof name !== "string" || !COLUMN.test(name))) problems.push("evals.datasets.expectedColumns: must be a list of 1 to 10 column names (letters, digits and '_')");
    else expectedColumns = value as string[];
  }
  const assert: EvalAssertion[] = [];
  if (raw["assert"] !== undefined) {
    if (!Array.isArray(raw["assert"])) problems.push("evals.datasets.assert: must be a list");
    else if (raw["assert"].length > maxAssertions) problems.push(`evals.datasets.assert: has more than ${maxAssertions} entries`);
    else raw["assert"].forEach((entry, i) => { const a = validateAssertion(problems, entry, `evals.datasets.assert[${i}]`); if (a) assert.push(a); });
  }
  const sha256: Record<string, string> = {};
  if (raw["sha256"] !== undefined) {
    if (!isObject(raw["sha256"])) problems.push("evals.datasets.sha256: must be a map of dataset URL to a 64-character hex digest");
    else for (const [url, digest] of Object.entries(raw["sha256"])) {
      if (typeof digest !== "string" || !/^[0-9a-fA-F]{64}$/.test(digest)) problems.push(`evals.datasets.sha256.${url.slice(0, 60)}: must be 64 hex characters`);
      else sha256[url] = digest.toLowerCase();
    }
  }
  return problems.length > before ? undefined : { allowRemote: raw["allowRemote"] === true, expectedColumns, assert, sha256 };
}
