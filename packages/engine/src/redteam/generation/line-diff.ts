/**
 * A small unified diff of two texts, line by line, for showing a proposed config change before it is written
 * (`redteam evals generate-assertions` without -w). Pure. A longest-common-subsequence table is fine for config-sized files; above
 * LINE_DIFF_MAX_CELLS the whole file is shown as one replaced hunk instead of spending time on a minimal diff.
 */

export const LINE_DIFF_MAX_CELLS = 4_000_000;

type Op = { kind: " " | "-" | "+"; line: string };

const lines = (text: string): string[] => {
  if (!text) return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
};

function operations(a: readonly string[], b: readonly string[]): Op[] {
  // Common head and tail first: an insertion into a config leaves most of it untouched.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail), midB = b.slice(head, b.length - tail);
  const ops: Op[] = a.slice(0, head).map(line => ({ kind: " ", line }));
  if ((midA.length + 1) * (midB.length + 1) > LINE_DIFF_MAX_CELLS) {
    ops.push(...midA.map(line => ({ kind: "-" as const, line })), ...midB.map(line => ({ kind: "+" as const, line })));
  } else {
    const n = midA.length, m = midB.length;
    const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) { ops.push({ kind: " ", line: midA[i]! }); i++; j++; }
      // Removals before additions on a tie, as diff tools print them.
      else if (i < n && (j >= m || table[i + 1]![j]! >= table[i]![j + 1]!)) { ops.push({ kind: "-", line: midA[i]! }); i++; }
      else { ops.push({ kind: "+", line: midB[j]! }); j++; }
    }
  }
  ops.push(...a.slice(a.length - tail).map(line => ({ kind: " " as const, line })));
  return ops;
}

/** A unified diff (`--- a/<path>`, `+++ b/<path>`, `@@` hunks with `context` lines around each change). Empty when the texts are equal. */
export function unifiedLineDiff(before: string, after: string, path: string, context = 3): string {
  if (before === after) return "";
  const ops = operations(lines(before), lines(after));
  const changed = ops.map((op, index) => (op.kind === " " ? -1 : index)).filter(index => index >= 0);
  if (!changed.length) return "";
  // Group changes whose context overlaps into one hunk.
  const hunks: [number, number][] = [];
  for (const index of changed) {
    const start = Math.max(0, index - context), end = Math.min(ops.length - 1, index + context);
    const last = hunks[hunks.length - 1];
    if (last && start <= last[1] + 1) last[1] = end; else hunks.push([start, end]);
  }
  const out = [`--- a/${path}`, `+++ b/${path}`];
  for (const [start, end] of hunks) {
    let oldLine = 1, newLine = 1;
    for (let k = 0; k < start; k++) { if (ops[k]!.kind !== "+") oldLine++; if (ops[k]!.kind !== "-") newLine++; }
    const body = ops.slice(start, end + 1);
    const oldCount = body.filter(op => op.kind !== "+").length, newCount = body.filter(op => op.kind !== "-").length;
    out.push(`@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`);
    for (const op of body) out.push(`${op.kind}${op.line}`);
  }
  return `${out.join("\n")}\n`;
}
