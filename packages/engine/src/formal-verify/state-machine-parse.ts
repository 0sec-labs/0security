/**
 * Parse Quint / TLC / Apalache counterexample traces into typed objects.
 */
import type { CounterexampleTrace, FormalBackendId } from "../shared/formal-verify.js";
import type { FormalSolverStatus } from "../shared/formal-verify.js";

export interface ParsedTraceOutput {
  status: FormalSolverStatus;
  trace?: CounterexampleTrace;
  detail?: string;
  /**
   * True when a random simulator (`quint run`) sampled traces and found no violation.
   * That is not a proof: status stays `unknown`, never `unsat`.
   */
  sampled?: boolean;
}

/** Detail for a sampled run with no violation. */
export const SAMPLED_NO_COUNTEREXAMPLE = "no-counterexample-found (sampled)";

function backendOf(id: FormalBackendId): "quint" | "tlc" | "apalache" {
  if (id === "z3") throw new Error("z3 is not a state-machine backend");
  return id;
}

function coerceValue(raw: string): unknown {
  const t = raw.trim().replace(/,$/, "");
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+$/.test(t)) return Number(t);
  return t.replace(/^"|"$/g, "");
}

/** Extract balanced `{ ... }` body starting at `openIdx`, respecting quoted strings. */
function extractBalancedBrace(text: string, openIdx: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
  }
  return undefined;
}

/** Split a state object body into top-level comma/newline entries without breaking nested braces/brackets. */
function splitTopLevelEntries(body: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < body.length) i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if ((ch === "," || ch === "\n") && braceDepth === 0 && bracketDepth === 0) {
      const part = body.slice(start, i).trim();
      if (part) entries.push(part);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

/** Extract JSON-ish state maps from Quint/TLC textual traces when present. */
function parseStateBlocks(text: string): Array<{ action?: string; state: Record<string, unknown> }> {
  const steps: Array<{ action?: string; state: Record<string, unknown> }> = [];

  // Quint run: [State N] { balance: 0, couponAvailable: true, user: { id: 1 } }
  const quintHeaders = text.matchAll(/\[State\s+\d+\]\s*\{/gi);
  for (const m of quintHeaders) {
    const openIdx = m.index! + m[0].length - 1;
    const body = extractBalancedBrace(text, openIdx);
    if (body === undefined) continue;
    const state: Record<string, unknown> = {};
    for (const entry of splitTopLevelEntries(body)) {
      const kv = /^([A-Za-z_][\w]*)\s*:\s*([\s\S]+)$/.exec(entry);
      if (!kv) continue;
      state[kv[1]!] = coerceValue(kv[2]!);
    }
    if (Object.keys(state).length > 0) steps.push({ state });
  }
  if (steps.length > 0) return steps;

  // TLC / verbose: "State N:" headers then key=value lines. Text before the first header
  // (banners, seeds, timings) is never a state.
  const header = /(?:^|\n)(?:\[?State\s+\d+\]?|=>\s*state)/i;
  if (!header.test(text)) return steps;
  const stateChunks = text.split(/(?:^|\n)(?:\[?State\s+\d+\]?|=>\s*state)/i).slice(1);
  for (const chunk of stateChunks) {
    const state: Record<string, unknown> = {};
    let action: string | undefined;
    const actionMatch = chunk.match(/(?:action|step)\s*[:=]\s*([A-Za-z_][\w]*)/i);
    if (actionMatch) action = actionMatch[1];
    const kv = chunk.matchAll(/([A-Za-z_][\w]*)\s*[:=]\s*([^\n,;{}]+)/g);
    for (const m of kv) {
      const key = m[1]!;
      if (/^(State|action|step|invariant|error)$/i.test(key)) continue;
      state[key] = coerceValue(m[2]!);
    }
    if (Object.keys(state).length > 0) steps.push(action ? { action, state } : { state });
  }
  return steps;
}

/** Prefer ITF JSON when Quint/Apalache emits it. */
function parseItfJson(text: string): Array<{ action?: string; state: Record<string, unknown> }> | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  // Try progressively smaller suffixes if multiple JSON blobs exist.
  for (const candidate of [text.slice(start), ...text.split(/\n(?=\{)/).filter((s) => s.trim().startsWith("{"))]) {
    try {
      const parsed = JSON.parse(candidate) as { states?: Array<{ action_taken?: string; vars?: Record<string, unknown> }> };
      if (!parsed.states || !Array.isArray(parsed.states)) continue;
      return parsed.states.map((s) => ({
        ...(s.action_taken ? { action: s.action_taken } : {}),
        state: (s.vars ?? {}) as Record<string, unknown>,
      }));
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/** A reported violation becomes `sat` only with a parsed trace; otherwise it is an error. */
function violationResult(text: string, backend: FormalBackendId, invariant: string): ParsedTraceOutput {
  const steps = parseItfJson(text) ?? parseStateBlocks(text);
  if (steps.length === 0) {
    return {
      status: "error",
      detail: "solver reported a violation but printed no trace that could be parsed; nothing to replay",
    };
  }
  return {
    status: "sat",
    trace: { backend: backendOf(backend), invariant, steps, rawTrace: text.slice(0, 8192) },
  };
}

export function parseStateMachineOutput(
  output: string,
  timedOut: boolean,
  backend: FormalBackendId,
  invariant: string,
  mode: "exhaustive" | "sampled" = "exhaustive",
): ParsedTraceOutput {
  if (timedOut) return { status: "timeout", detail: "state-machine solver timed out" };
  const text = output.trim();
  if (!text) return { status: "error", detail: "empty state-machine solver output" };

  const lower = text.toLowerCase();
  const explicitViolation =
    /\[violation\]|invariant(?:\s+[A-Za-z0-9_]+)?\s+(?:is\s+)?violated|found a violation|violation of|\b[1-9]\d*\s+counterexamples?\b/i.test(
      text,
    );
  if (explicitViolation) {
    return violationResult(text, backend, invariant);
  }

  const explicitError = /^(?:error|fatal|exception|failed to|tlc threw)\b|\berror:\s|\bunknown option\b/im.test(text);
  if (explicitError) {
    return { status: "error", detail: text.slice(0, 500) };
  }

  const noViolation =
    /\[ok\]\s*no violation|no\s+violation found|invariant\s+holds|no error has been found|checker reports no error|model checking completed\. no error/i.test(
      lower,
    );
  if (noViolation) {
    // A random simulator only sampled some traces: report that, never UNSAT.
    if (mode === "sampled") return { status: "unknown", detail: SAMPLED_NO_COUNTEREXAMPLE, sampled: true };
    return { status: "unsat" };
  }

  if (/\bcounterexample\b/i.test(text) && !/\b(?:0|no)\s+counterexamples?\b/i.test(lower)) {
    return violationResult(text, backend, invariant);
  }

  if (/unknown|timeout|out of resources|solver result is unknown/i.test(lower)) {
    return { status: "unknown", detail: text.slice(0, 500) };
  }

  if (/error|exception|failed to/i.test(lower)) {
    return { status: "error", detail: text.slice(0, 500) };
  }

  // Quint run may print "Violation of" differently; also accept explicit marker we inject in tests.
  if (/\[FORMAL_CEX\]/.test(text)) return violationResult(text, backend, invariant);

  return { status: "unknown", detail: `unrecognized state-machine output: ${text.slice(0, 300)}` };
}
