/**
 * Parse Z3 / SMT-LIB2 CLI output into typed solver results.
 * Malformed output never becomes a finding — status falls back to error/unknown.
 */
import type { CounterexampleWitness } from "../shared/formal-verify.js";
import type { FormalSolverStatus } from "../shared/formal-verify.js";

export interface ParsedZ3Output {
  status: FormalSolverStatus;
  witness?: CounterexampleWitness;
  detail?: string;
}

function stripComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const idx = line.indexOf(";");
      return idx >= 0 ? line.slice(0, idx) : line;
    })
    .join("\n");
}

/** Parse a single SMT value atom into JS. */
export function parseSmtAtom(raw: string): string | number | boolean {
  const t = raw.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  // Bit-vector / hex
  if (/^#x[0-9a-fA-F]+$/.test(t)) return Number.parseInt(t.slice(2), 16);
  if (/^#b[01]+$/.test(t)) return Number.parseInt(t.slice(2), 2);
  // String literal "..."
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/""/g, '"');
  }
  // (|...|) quoted symbols
  if (t.startsWith("|") && t.endsWith("|") && t.length >= 2) return t.slice(1, -1);
  // (- 3) style
  const neg = t.match(/^\(\s*-\s+(\d+)\s*\)$/);
  if (neg) return -Number(neg[1]);
  return t;
}

/**
 * Extract (define-fun name () Sort value) and ((name value)) pairs from a model.
 */
export function parseModelAssignments(modelText: string): Record<string, string | number | boolean> {
  const assignments: Record<string, string | number | boolean> = {};
  const text = stripComments(modelText);

  // (define-fun name () Sort value)
  const defineFun = /\(define-fun\s+([^\s()]+)\s*\(\s*\)\s+[^\s()]+\s+([^)]*(?:\([^)]*\)[^)]*)*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = defineFun.exec(text)) !== null) {
    const name = m[1]!.startsWith("|") ? m[1]!.slice(1, -1) : m[1]!;
    assignments[name] = parseSmtAtom(m[2]!.trim());
  }

  // get-value style: ((x 1) (y true) (s "a"))
  const pairs = /\(\s*([^\s()]+)\s+((?:"(?:[^"]|"")*"|#x[0-9a-fA-F]+|#b[01]+|-?\d+|true|false|\([^)]*\)|[^\s()]+))\s*\)/g;
  while ((m = pairs.exec(text)) !== null) {
    const name = m[1]!.startsWith("|") ? m[1]!.slice(1, -1) : m[1]!;
    if (name === "model" || name === "error") continue;
    if (!(name in assignments)) assignments[name] = parseSmtAtom(m[2]!);
  }

  return assignments;
}

export function parseZ3Output(output: string, timedOut: boolean): ParsedZ3Output {
  if (timedOut) return { status: "timeout", detail: "solver timed out" };
  const text = output.trim();
  if (!text) return { status: "error", detail: "empty solver output" };

  const lower = text.toLowerCase();
  if (/\berror\b/.test(lower) && !/\bsat\b/.test(lower) && !/\bunsat\b/.test(lower)) {
    return { status: "error", detail: text.slice(0, 500) };
  }

  // First decisive status line wins.
  const lines = text.split(/\r?\n/).map((l) => l.trim().toLowerCase());
  let status: FormalSolverStatus | undefined;
  for (const line of lines) {
    if (line === "sat") {
      status = "sat";
      break;
    }
    if (line === "unsat") {
      status = "unsat";
      break;
    }
    if (line === "unknown") {
      status = "unknown";
      break;
    }
  }
  if (!status) {
    if (/\bsat\b/.test(lower) && !/\bunsat\b/.test(lower)) status = "sat";
    else if (/\bunsat\b/.test(lower)) status = "unsat";
    else if (/\bunknown\b/.test(lower)) status = "unknown";
    else return { status: "error", detail: `unrecognized solver output: ${text.slice(0, 300)}` };
  }

  if (status !== "sat") return { status };

  const assignments = parseModelAssignments(text);
  const witness: CounterexampleWitness = {
    backend: "z3",
    assignments,
    rawModel: text.slice(0, 4096),
  };
  return { status: "sat", witness };
}
