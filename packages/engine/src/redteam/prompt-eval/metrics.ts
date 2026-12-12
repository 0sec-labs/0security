/**
 * Named and derived metrics of a prompt eval. An assertion may carry `metric: <name>`; its results are summed per target and per
 * target and prompt (count, passes, mean score, pass rate). `derivedMetrics: [{ name, formula }]` then computes new numbers from
 * those with a small arithmetic language: numbers, metric names, + - * / and parentheses, unary minus, and min, max, abs and sqrt.
 * The formula is parsed here into a tree and walked; nothing is ever evaluated as code, so a formula cannot do anything but arithmetic.
 *
 * In a formula, `name` is the metric's mean score (0 to 1), and `name.sum`, `name.count`, `name.pass`, `name.fail`, `name.passRate`
 * and `name.mean` pick one statistic. A derived metric may use the derived metrics listed before it. A value that cannot be computed
 * (a metric with no conclusive result, or a division by zero) is null and shown as n/a, never as 0.
 */
import type { AssertionResult } from "./assertions.js";

export const METRIC_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const METRIC_LIMITS = { derived: 20, formula: 500, depth: 32 } as const;
export const METRIC_FIELDS = ["sum", "count", "pass", "fail", "passRate", "mean"] as const;
type MetricField = (typeof METRIC_FIELDS)[number];
const FUNCTIONS = { min: Math.min, max: Math.max, abs: Math.abs, sqrt: Math.sqrt } as const;
type FunctionName = keyof typeof FUNCTIONS;

export interface DerivedMetric { name: string; formula: string }
/** One named metric over a set of cells. Inconclusive results are counted but left out of the sum, mean and pass rate. */
export interface NamedMetricStats { count: number; pass: number; fail: number; inconclusive: number; sum: number; mean: number | null; passRate: number | null }
/** Metrics of one target, over every prompt (`prompt` absent) or one prompt. */
export interface MetricGroup { target: string; prompt?: string; named: Record<string, NamedMetricStats>; derived: Record<string, number | null> }
export interface EvalMetrics { names: string[]; derived: DerivedMetric[]; groups: MetricGroup[] }

type Node =
  | { kind: "num"; value: number }
  | { kind: "ref"; name: string; field?: MetricField }
  | { kind: "neg"; arg: Node }
  | { kind: "bin"; op: "+" | "-" | "*" | "/"; left: Node; right: Node }
  | { kind: "call"; fn: FunctionName; args: Node[] };

/** Parses a formula. Returns the tree or the reason it is not valid; never throws. */
export function parseFormula(formula: string): { ok: true; node: Node; refs: { name: string; field?: MetricField }[] } | { ok: false; error: string } {
  if (formula.length > METRIC_LIMITS.formula) return { ok: false, error: `is longer than ${METRIC_LIMITS.formula} characters` };
  const tokens: string[] = [];
  const re = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z]+)?)|([-+*/(),]))/y;
  let at = 0;
  while (at < formula.length) {
    if (/^\s*$/.test(formula.slice(at))) break;
    re.lastIndex = at;
    const m = re.exec(formula);
    if (!m) return { ok: false, error: `unexpected character '${formula.slice(at).trimStart()[0]}'` };
    tokens.push(m[1] ?? m[2] ?? m[3]!);
    at = re.lastIndex;
  }
  if (!tokens.length) return { ok: false, error: "is empty" };
  const refs: { name: string; field?: MetricField }[] = [];
  let i = 0;
  const peek = (): string | undefined => tokens[i];
  const fail = (error: string): never => { throw new FormulaError(error); };
  const primary = (depth: number): Node => {
    if (depth > METRIC_LIMITS.depth) fail("is nested too deeply");
    const token = tokens[i++];
    if (token === undefined) return fail("ends too early");
    if (token === "-") return { kind: "neg", arg: primary(depth + 1) };
    if (token === "+") return primary(depth + 1);
    if (token === "(") { const node = sum(depth + 1); if (tokens[i++] !== ")") fail("is missing a ')'"); return node; }
    if (/^[\d.]/.test(token)) return { kind: "num", value: Number(token) };
    if (/^[A-Za-z_]/.test(token)) {
      if (peek() === "(") {
        if (!own(FUNCTIONS, token)) fail(`'${token.slice(0, 40)}' is not a function (use min, max, abs or sqrt)`);
        i++;
        const args: Node[] = [];
        if (peek() !== ")") for (;;) { args.push(sum(depth + 1)); if (peek() === ",") { i++; continue; } break; }
        if (tokens[i++] !== ")") fail("is missing a ')'");
        const fn = token as FunctionName;
        if ((fn === "abs" || fn === "sqrt") && args.length !== 1) fail(`${fn} takes one value`);
        if ((fn === "min" || fn === "max") && args.length < 1) fail(`${fn} needs at least one value`);
        return { kind: "call", fn, args };
      }
      const [name, field] = token.split(".") as [string, string | undefined];
      if (field !== undefined && !(METRIC_FIELDS as readonly string[]).includes(field)) fail(`'.${field.slice(0, 20)}' is not a metric statistic (use ${METRIC_FIELDS.join(", ")})`);
      const ref = { name, ...(field !== undefined ? { field: field as MetricField } : {}) };
      refs.push(ref);
      return { kind: "ref", ...ref };
    }
    return fail(`unexpected '${token}'`);
  };
  const product = (depth: number): Node => {
    let left = primary(depth);
    while (peek() === "*" || peek() === "/") { const op = tokens[i++] as "*" | "/"; left = { kind: "bin", op, left, right: primary(depth) }; }
    return left;
  };
  const sum = (depth: number): Node => {
    let left = product(depth);
    while (peek() === "+" || peek() === "-") { const op = tokens[i++] as "+" | "-"; left = { kind: "bin", op, left, right: product(depth) }; }
    return left;
  };
  try {
    const node = sum(0);
    if (i < tokens.length) return { ok: false, error: `unexpected '${tokens[i]}'` };
    return { ok: true, node, refs };
  } catch (error) {
    if (error instanceof FormulaError) return { ok: false, error: error.message };
    throw error;
  }
}
class FormulaError extends Error {}
const own = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

/** Looks up one reference; null when the value is not known. */
export type MetricLookup = (name: string, field?: MetricField) => number | null;

/** Evaluates a parsed formula. Any null operand, division by zero or non-finite result gives null. */
export function evaluateFormula(node: Node, lookup: MetricLookup): number | null {
  const walk = (n: Node): number | null => {
    switch (n.kind) {
      case "num": return n.value;
      case "ref": return lookup(n.name, n.field);
      case "neg": { const v = walk(n.arg); return v === null ? null : -v; }
      case "call": { const args = n.args.map(walk); if (args.some(a => a === null)) return null; return (FUNCTIONS[n.fn] as (...values: number[]) => number)(...(args as number[])); }
      case "bin": {
        const a = walk(n.left), b = walk(n.right);
        if (a === null || b === null) return null;
        if (n.op === "/" && b === 0) return null;
        return n.op === "+" ? a + b : n.op === "-" ? a - b : n.op === "*" ? a * b : a / b;
      }
    }
  };
  const value = walk(node);
  return value === null || !Number.isFinite(value) ? null : value;
}

/**
 * Checks `derivedMetrics` against the named metrics the config uses. Pushes `evals.derivedMetrics[i].<key>: message` problems
 * (unknown metric names included) and returns the normalised list.
 */
export function validateDerivedMetrics(raw: unknown, named: ReadonlySet<string>, problems: string[]): DerivedMetric[] {
  if (!Array.isArray(raw)) { problems.push("evals.derivedMetrics: must be a list of { name, formula }"); return []; }
  if (raw.length > METRIC_LIMITS.derived) { problems.push(`evals.derivedMetrics: has more than ${METRIC_LIMITS.derived} entries`); return []; }
  const out: DerivedMetric[] = [];
  const known = new Set<string>();
  raw.forEach((item, index) => {
    const path = `evals.derivedMetrics[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) { problems.push(`${path}: must be a mapping with name and formula`); return; }
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) if (key !== "name" && key !== "formula") problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed here: name, formula)`);
    const name = entry["name"], formula = entry["formula"];
    let good = true;
    if (typeof name !== "string" || !METRIC_NAME.test(name)) { problems.push(`${path}.name: must be a name of letters, digits and '_' that starts with a letter or '_'`); good = false; }
    else if (named.has(name) || known.has(name)) { problems.push(`${path}.name: '${name}' is already a metric name`); good = false; }
    if (typeof formula !== "string" || !formula.trim()) { problems.push(`${path}.formula: must be a non-empty string`); return; }
    const parsed = parseFormula(formula);
    if (!parsed.ok) { problems.push(`${path}.formula: ${parsed.error}`); return; }
    for (const ref of parsed.refs) {
      if (named.has(ref.name)) continue;
      if (known.has(ref.name)) { if (ref.field) { problems.push(`${path}.formula: '${ref.name}' is a derived metric, so it has no .${ref.field}`); good = false; } continue; }
      problems.push(`${path}.formula: '${ref.name.slice(0, 40)}' is not a metric (named: ${[...named].join(", ") || "none"}${known.size ? `; derived before this one: ${[...known].join(", ")}` : ""})`);
      good = false;
    }
    if (good && typeof name === "string") { out.push({ name, formula }); known.add(name); }
  });
  return out;
}

/** The number one result adds to its metric: a scored check its score, otherwise 1 for a pass and 0 for a fail. Undefined when inconclusive. */
export function metricValue(result: AssertionResult): number | undefined {
  if (result.status === "inconclusive") return undefined;
  // A negated check keeps the score of its positive form, which would count the wrong way; it counts as 1 or 0.
  if (result.score !== undefined && !result.type.startsWith("not-")) return result.score;
  return result.status === "pass" ? 1 : 0;
}

function tally(cells: readonly { assertions: readonly AssertionResult[] }[], names: readonly string[]): Record<string, NamedMetricStats> {
  const out: Record<string, NamedMetricStats> = {};
  for (const name of names) out[name] = { count: 0, pass: 0, fail: 0, inconclusive: 0, sum: 0, mean: null, passRate: null };
  for (const cell of cells) for (const result of cell.assertions) {
    if (!result.metric || !own(out, result.metric)) continue;
    const stats = out[result.metric]!;
    stats.count++;
    const value = metricValue(result);
    if (value === undefined) { stats.inconclusive++; continue; }
    stats.sum += value;
    if (result.status === "pass") stats.pass++; else stats.fail++;
  }
  for (const stats of Object.values(out)) {
    const conclusive = stats.pass + stats.fail;
    stats.sum = Math.round(stats.sum * 1e6) / 1e6;
    stats.mean = conclusive ? stats.sum / conclusive : null;
    stats.passRate = conclusive ? stats.pass / conclusive : null;
  }
  return out;
}

function derive(named: Record<string, NamedMetricStats>, derived: readonly DerivedMetric[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const metric of derived) {
    const parsed = parseFormula(metric.formula);
    out[metric.name] = parsed.ok ? evaluateFormula(parsed.node, (name, field) => {
      if (own(named, name)) return named[name]![field ?? "mean"];
      return own(out, name) && !field ? out[name]! : null;
    }) : null;
  }
  return out;
}

/**
 * Metrics per target (over all its prompts) and per target and prompt, in target then prompt order. Undefined when no assertion
 * has a metric and there are no derived metrics, so results without metrics keep their old shape.
 */
export function summarizeMetrics(cells: readonly { prompt: string; target: string; assertions: readonly AssertionResult[] }[], targets: readonly string[], derived: readonly DerivedMetric[] = []): EvalMetrics | undefined {
  const names = [...new Set(cells.flatMap(cell => cell.assertions.map(a => a.metric).filter((m): m is string => Boolean(m))))].sort();
  if (!names.length && !derived.length) return undefined;
  const groups: MetricGroup[] = [];
  for (const target of targets) {
    const mine = cells.filter(cell => cell.target === target);
    const named = tally(mine, names);
    groups.push({ target, named, derived: derive(named, derived) });
    for (const prompt of [...new Set(mine.map(cell => cell.prompt))]) {
      const per = tally(mine.filter(cell => cell.prompt === prompt), names);
      groups.push({ target, prompt, named: per, derived: derive(per, derived) });
    }
  }
  return { names, derived: [...derived], groups };
}

/** Collects the metric names used by assertions, for checking formulas. */
export function metricNames(assertions: Iterable<{ metric?: string }>): Set<string> {
  const out = new Set<string>();
  for (const a of assertions) if (a.metric) out.add(a.metric);
  return out;
}
