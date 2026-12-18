/** A line diff of two texts, shared by prompt versions (prompts/diff.ts) and dataset versions (redteam/prompt-eval/dataset-store.ts). */
export type DiffLine = { op: "same" | "add" | "remove"; text: string };

const MAX_LINES = 4000;

/** Longest-common-subsequence line diff. Inputs beyond MAX_LINES lines are compared as whole blocks. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n"); const b = after.split("\n");
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return before === after ? a.map(text => ({ op: "same" as const, text })) : [...a.map(text => ({ op: "remove" as const, text })), ...b.map(text => ({ op: "add" as const, text }))];
  }
  const rows = a.length + 1; const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1]! + 1 : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!);
  }
  const out: DiffLine[] = []; let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ op: "same", text: a[i]! }); i++; j++; }
    else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) out.push({ op: "remove", text: a[i++]! });
    else out.push({ op: "add", text: b[j++]! });
  }
  while (i < a.length) out.push({ op: "remove", text: a[i++]! });
  while (j < b.length) out.push({ op: "add", text: b[j++]! });
  return out;
}
