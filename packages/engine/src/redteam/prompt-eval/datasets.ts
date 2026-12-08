/**
 * Expands eval cases that name a `dataset` into one case per row. The file is read with the dataset loader's limits (size, rows,
 * columns, path confined to the config's folder, symlinks refused). Pure apart from the injected loader, so tests need no files.
 */
import { DatasetError, loadDataset, type DatasetRow } from "../history/dataset.js";
import type { EvalsConfig } from "./schema.js";

/** Most cases one run may expand to. Each case runs against every prompt and target, so this bounds the cost of a large file. */
export const EXPANDED_CASE_LIMIT = 500;

export interface ExpandedEvals { evals: EvalsConfig; notes: string[] }

/**
 * A case without a dataset is kept as is. A case with one becomes `<id>#1 ... <id>#n`, with the case's own `vars` as defaults and
 * each row's variables on top, and the same assertions. Throws a DatasetError for an unreadable file or too many cases.
 */
export function expandDatasets(evals: EvalsConfig, baseDir: string, load: (path: string, baseDir: string) => DatasetRow[] = loadDataset): ExpandedEvals {
  if (!evals.cases.some(c => c.dataset)) return { evals, notes: [] };
  const cases: EvalsConfig["cases"] = []; const notes: string[] = [];
  for (const evalCase of evals.cases) {
    if (!evalCase.dataset) { cases.push(evalCase); continue; }
    const rows = load(evalCase.dataset, baseDir);
    notes.push(`case ${evalCase.id}: ${rows.length} row${rows.length === 1 ? "" : "s"} from ${evalCase.dataset}`);
    rows.forEach((row, index) => {
      const { dataset: _dataset, ...rest } = evalCase;
      cases.push({ ...rest, id: `${evalCase.id}#${index + 1}`, vars: { ...evalCase.vars, ...row.vars } });
    });
    if (cases.length > EXPANDED_CASE_LIMIT) throw new DatasetError(`datasets expand to more than ${EXPANDED_CASE_LIMIT} cases; split the file or lower the number of rows`);
  }
  return { evals: { ...evals, cases }, notes };
}
