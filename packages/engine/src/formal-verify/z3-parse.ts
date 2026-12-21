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
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '"') {
        if (text[i + 1] === '"') {
          out += '"';
          i += 1;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ";") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Find matching closing ')' index for '(' at `openIdx`, respecting SMT-LIB string literals. */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Extract quote-aware `(define-fun name () Sort value)` assignments. */
function parseDefineFuns(text: string): Record<string, string | number | boolean> {
  const assignments: Record<string, string | number | boolean> = {};
  const headerRe = /\(define-fun\s+([^\s()]+)\s*\(\s*\)\s+[^\s()]+\s+/g;
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(text)) !== null) {
    const closeIdx = findMatchingParen(text, m.index);
    if (closeIdx < 0) continue;
    const rawName = m[1]!;
    const name = rawName.startsWith("|") && rawName.endsWith("|") && rawName.length >= 2 ? rawName.slice(1, -1) : rawName;
    const rawValue = text.slice(m.index + m[0].length, closeIdx).trim();
    if (rawValue) assignments[name] = parseSmtAtom(rawValue);
    headerRe.lastIndex = closeIdx + 1;
  }
  return assignments;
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
  const text = stripComments(modelText);
  const assignments = parseDefineFuns(text);

  // get-value style: ((x 1) (y true) (s "a"))
  const pairs = /\(\s*([^\s()]+)\s+((?:"(?:[^"]|"")*"|#x[0-9a-fA-F]+|#b[01]+|-?\d+|true|false|\([^)]*\)|[^\s()]+))\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = pairs.exec(text)) !== null) {
    const name = m[1]!.startsWith("|") ? m[1]!.slice(1, -1) : m[1]!;
    if (name === "model" || name === "error" || name === "define-fun") continue;
    if (!(name in assignments)) assignments[name] = parseSmtAtom(m[2]!);
  }

  return assignments;
}

export function parseZ3Output(output: string, timedOut: boolean): ParsedZ3Output {
  if (timedOut) return { status: "timeout", detail: "solver timed out" };
  const text = output.trim();
  if (!text) return { status: "error", detail: "empty solver output" };

  const lines = text.split(/\r?\n/).map((l) => l.trim().toLowerCase());
  const lower = text.toLowerCase();
  if (/\berror\b/.test(lower) && !/\bsat\b/.test(lower) && !/\bunsat\b/.test(lower)) {
    return { status: "error", detail: text.slice(0, 500) };
  }

  // First decisive line wins. An (error ...) line before any verdict is an error, even when its message says
  // "sat"; one after the verdict is about a later command (z3 prints "model is not available" for the
  // (get-model) the runner appends after an unsat check) and does not change the verdict.
  let status: FormalSolverStatus | undefined;
  for (const line of lines) {
    if (/^\(error\b/.test(line)) return { status: "error", detail: text.slice(0, 500) };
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
