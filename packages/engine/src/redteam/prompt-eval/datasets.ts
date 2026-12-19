/**
 * Expands eval cases that name a `dataset` into one case per row. The file is read with the dataset loader's limits (size, rows,
 * columns, path confined to the config's folder, symlinks refused); a remote dataset is only read from text the caller already fetched
 * under the opt-in rules (see dataset-remote.ts). Pure apart from the injected loader, so tests need no files.
 */
import { DatasetError } from "../history/dataset.js";
import { DEFAULT_EXPECTED_COLUMNS } from "./dataset-config.js";
import { loadDatasetRows, parseDatasetText, type EvalDatasetRow, type LoadColumns } from "./dataset-load.js";
import { fetchRemoteDataset, isRemoteDataset, type RemoteDataset, type RemoteOptions } from "./dataset-remote.js";
import { selectRows, type DatasetSelectOptions } from "./dataset-select.js";
import { validateAssertion } from "./assertions/validate.js";
import { EVAL_LIMITS, type EvalAssertion, type EvalsConfig } from "./schema.js";
import { expandTemplates } from "./templates.js";

/** Most cases one run may expand to. Each case runs against every prompt and target, so this bounds the cost of a large file. */
export const EXPANDED_CASE_LIMIT = EVAL_LIMITS.expandedCases;

export interface ExpandedEvals { evals: EvalsConfig; notes: string[] }
export interface ExpandOptions { select?: DatasetSelectOptions; /** Remote datasets already fetched, by the source string the case names. */ remote?: ReadonlyMap<string, RemoteDataset> }
type Loader = (path: string, baseDir: string, columns: LoadColumns) => EvalDatasetRow[];

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const SKIP_FIELDS = new Set(["type", "rubricId", "pattern", "flags"]);

/** Types whose text is used as written when graded; every other check fills `{{name}}` in its fields again (assertions/local.ts `fill`). */
const LITERAL_TYPES = new Set(["contains", "not-contains"]);
/** Keeps template syntax in a filled-in value as text when the check renders its field again, so `{{ .Values.x }}` in a passage stays literal. */
const keepLiteral = (value: string): string => value.replace(/\{\{|\{%/g, open => `{% raw %}${open}{% endraw %}`);

/**
 * Fills `{{name}}` in the text fields of a raw assertion (not the type, rubric id or regex pattern, which stay literal). A missing
 * `{{expected}}` is an error; other unknown names stay as written. A value is inserted once: braces inside it are escaped for the checks
 * that render their fields again at grading time.
 */
function renderAssertion(raw: Record<string, unknown>, vars: Readonly<Record<string, string>>, where: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const literal = LITERAL_TYPES.has(String(raw["type"]));
  for (const [key, value] of Object.entries(raw)) {
    out[key] = typeof value !== "string" || SKIP_FIELDS.has(key) ? value : value.replace(PLACEHOLDER, (whole, name: string) => {
      if (Object.prototype.hasOwnProperty.call(vars, name)) return literal ? vars[name]! : keepLiteral(vars[name]!);
      if (name === "expected") throw new DatasetError(`dataset: ${where} uses {{expected}} but the row has no expected answer (columns: ${DEFAULT_EXPECTED_COLUMNS.join(", ")}, or evals.datasets.expectedColumns)`);
      return whole;
    });
  }
  return out;
}

/**
 * A case without a dataset is kept as is. A case with one becomes `<id>#1 ... <id>#n` (n is the row's number in the file), with the
 * case's own `vars` as defaults and each row's variables on top, `{{expected}}` set from the row's expected column, and the case's
 * assertions plus `evals.datasets.assert` plus the row's own. Throws a DatasetError for an unreadable file, a row without any
 * assertion, a bad row assertion or too many cases.
 */
export function expandDatasets(evals: EvalsConfig, baseDir: string, load: Loader = loadDatasetRows, options: ExpandOptions = {}): ExpandedEvals {
  if (!evals.cases.some(c => c.dataset)) return { evals, notes: [] };
  const columns: LoadColumns = { expectedColumns: evals.datasets?.expectedColumns ?? DEFAULT_EXPECTED_COLUMNS };
  const shared = evals.datasets?.assert ?? [];
  const cases: EvalsConfig["cases"] = []; const notes: string[] = [];
  for (const evalCase of evals.cases) {
    if (!evalCase.dataset) { cases.push(evalCase); continue; }
    const source = evalCase.dataset;
    let rows: EvalDatasetRow[];
    if (isRemoteDataset(source)) {
      const remote = options.remote?.get(source);
      if (!remote) throw new DatasetError(`dataset: ${source.slice(0, 80)} is a remote dataset and was not fetched; set evals.datasets.allowRemote: true`);
      notes.push(remote.note);
      rows = parseDatasetText(remote.ext, remote.text, columns);
    } else rows = load(source, baseDir, columns);
    const selected = selectRows(rows, options.select);
    const filtered = selected.length !== rows.length;
    notes.push(`case ${evalCase.id}: ${filtered ? `${selected.length} of ${rows.length} rows selected` : `${rows.length} row${rows.length === 1 ? "" : "s"}`} from ${source.length > 80 ? `${source.slice(0, 80)}...` : source}`);
    selected.forEach(row => {
      const number = row.index ?? rows.indexOf(row) + 1;
      const id = `${evalCase.id}#${number}`;
      const { dataset: _dataset, ...rest } = evalCase;
      const vars = { ...evalCase.vars, ...row.vars, ...(row.expected !== undefined ? { expected: row.expected } : {}) };
      const problems: string[] = [];
      const own = row.assertions?.length ? expandTemplates(row.assertions, evals.assertionTemplates ?? {}, `dataset ${evalCase.id} row ${number} assert`, problems) as Record<string, unknown>[] : [];
      const raw: Record<string, unknown>[] = [...evalCase.assert, ...shared, ...own] as Record<string, unknown>[];
      const assert: EvalAssertion[] = [];
      raw.forEach((entry, i) => {
        const a = validateAssertion(problems, renderAssertion(entry, vars, `row ${number} of ${evalCase.id}`), `dataset ${evalCase.id} row ${number} assert[${i}]`);
        if (a) assert.push(a);
      });
      if (problems.length) throw new DatasetError(`dataset: ${problems[0]!.slice(0, 200)}`);
      if (!assert.length) throw new DatasetError(`dataset: row ${number} of ${evalCase.id} has no assertion; add case assert, evals.datasets.assert or an assert_* / __assert column`);
      if (assert.length > EVAL_LIMITS.assertions) throw new DatasetError(`dataset: row ${number} of ${evalCase.id} has more than ${EVAL_LIMITS.assertions} assertions`);
      cases.push({ ...rest, id, vars, assert, ...(row.options ? { options: { ...evalCase.options, ...row.options } } : {}), ...(row.description ? { description: row.description } : {}), ...(row.tags ? { tags: row.tags } : {}), ...(row.metadata || evalCase.metadata ? { metadata: { ...evalCase.metadata, ...row.metadata } } : {}) });
    });
    if (cases.length > EXPANDED_CASE_LIMIT) throw new DatasetError(`datasets expand to more than ${EXPANDED_CASE_LIMIT} cases; split the file or lower the number of rows`);
  }
  return { evals: { ...evals, cases }, notes };
}

/**
 * Fetches every remote dataset the cases name (once per source). Does nothing, and contacts nothing, when no case names one. Refuses when
 * `evals.datasets.allowRemote` is not true. Only sources written in the operator's own config are considered.
 */
export async function fetchRemoteDatasets(evals: EvalsConfig, options: Omit<RemoteOptions, "allowRemote" | "sha256">): Promise<Map<string, RemoteDataset>> {
  const out = new Map<string, RemoteDataset>();
  for (const evalCase of evals.cases) {
    const source = evalCase.dataset;
    if (!source || !isRemoteDataset(source) || out.has(source)) continue;
    out.set(source, await fetchRemoteDataset(source, { ...options, allowRemote: evals.datasets?.allowRemote === true, ...(evals.datasets?.sha256[source] ? { sha256: evals.datasets.sha256[source] } : {}) }));
  }
  return out;
}
