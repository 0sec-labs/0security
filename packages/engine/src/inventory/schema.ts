/**
 * Declarative schema, safe-regex validation, and YAML/JSON loader for entry-point matchers.
 * Matchers stay pure data — never executable code.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { IsolatedRegex, IsolatedWorkerUnavailableError } from "./isolated-regex.js";
import { unsafeRegexReason } from "./safe-regex.js";

export const UNIT_KINDS = ["http-route", "webhook", "queue-consumer", "cron", "cli-main", "deserialization", "file-upload", "exec", "other"] as const;
export type UnitKind = typeof UNIT_KINDS[number];
export const isEntryPointKind = (kind: UnitKind): boolean => kind !== "other";

export interface LineMatcher {
  kind: UnitKind;
  /** File extensions (no dot) this applies to; every source file when absent. */
  exts?: readonly string[];
  /** Only files whose relative path matches. */
  pathRe?: RegExp;
  /** Lines to match. The first capture group, then the second, name the unit. */
  lineRe: RegExp;
  /** Most units this matcher gives one file (default 25). */
  perFile?: number;
  /** Format the name from the match; default is the captures joined by a space. */
  name?: (match: RegExpExecArray) => string | undefined;
  /** Stop at the first line matching this (Rails `private`). */
  stopRe?: RegExp;
  /** Set on matchers from an operator file: the scan caps their total units, their line length and their time. */
  extra?: { label: string; maxTotal: number };
}

export interface PathMatcher {
  kind: UnitKind;
  pathRe: RegExp;
  name: string;
  extra?: { label: string; maxTotal: number };
}

export const MAX_MATCHERS_PER_FILE = 200;
export const MAX_PER_FILE_MATCHES = 50;
export const MAX_PATTERN_LENGTH = 512;
export const MAX_MATCHER_FILE_BYTES = 256 * 1024;
/** Most units one operator matcher may give a whole scan. */
export const MAX_TOTAL_MATCHES_PER_MATCHER = 500;
export const MAX_EXAMPLES = 10;
const MAX_EXAMPLE_LENGTH = 300;

/** The entry-point kinds a matcher may produce; `other` is the inventory's own group for files nothing matched. */
const MATCHER_KINDS = UNIT_KINDS.filter(kind => kind !== "other") as unknown as readonly [UnitKind, ...UnitKind[]];
const UnitKindSchema = z.enum(MATCHER_KINDS as unknown as [string, ...string[]]);
const FlagsSchema = z.string().regex(/^[imu]*$/);
const ExampleList = z.array(z.string().min(1).max(MAX_EXAMPLE_LENGTH)).min(1).max(MAX_EXAMPLES);

/** Executable examples: text that must match and text that must not. They are checked when the file loads. */
const ExamplesSchema = z.strictObject({ match: ExampleList, noMatch: ExampleList });

const LineMatcherSpecSchema = z.strictObject({
  kind: UnitKindSchema,
  exts: z.array(z.string().min(1).max(16)).max(40).optional(),
  pathPattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  pathFlags: FlagsSchema.optional(),
  linePattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
  lineFlags: FlagsSchema.optional(),
  stopPattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  stopFlags: FlagsSchema.optional(),
  perFile: z.number().int().min(1).max(MAX_PER_FILE_MATCHES).optional(),
  nameTemplate: z.string().max(120).optional(),
  /** `match` lines must match `linePattern`; `noMatch` lines must not. */
  examples: ExamplesSchema,
});

const PathMatcherSpecSchema = z.strictObject({
  kind: UnitKindSchema,
  pathPattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
  pathFlags: FlagsSchema.optional(),
  name: z.string().min(1).max(120),
  /** Relative paths: `match` ones must match `pathPattern`; `noMatch` ones must not. */
  examples: ExamplesSchema,
});

export const MatcherConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  /** In an operator file this adds to the built-in webhook name pattern; it never replaces it. */
  webhookNamePattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  webhookNameFlags: FlagsSchema.optional(),
  webhookNameExamples: ExamplesSchema.optional(),
  lineMatchers: z.array(LineMatcherSpecSchema).max(MAX_MATCHERS_PER_FILE).default([]),
  pathMatchers: z.array(PathMatcherSpecSchema).max(MAX_MATCHERS_PER_FILE).default([]),
});

export type MatcherConfigSpec = z.infer<typeof MatcherConfigSchema>;
/** What a proposal supplies: everything but the version. */
export type MatcherProposal = Omit<z.input<typeof MatcherConfigSchema>, "version">;

export interface CompileOptions {
  /** Bundled data that ships with 0: may use lookbehind. Only the bundled file's loader sets this; no operator or repository path does. */
  trusted?: boolean;
  /** Tests only: the time all examples of one file together may take (default 3000). */
  examplesBudgetMs?: number;
}

/** Compile a regex pattern after rejecting unsafe constructs (see safe-regex.ts) and invalid flags. */
export function compileSafeRegex(pattern: string, flags = "", options: CompileOptions = {}): RegExp {
  if (!pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Matcher pattern must be 1..${MAX_PATTERN_LENGTH} characters`);
  }
  if (!/^[imu]*$/.test(flags) || new Set(flags).size !== flags.length) {
    throw new Error(`Unsupported regex flags "${flags}" (allowed: i, m, u, each once)`);
  }
  const reason = unsafeRegexReason(pattern, flags, { trusted: options.trusted === true });
  if (reason) throw new Error(`Unsafe regular expression (${reason}): ${pattern}`);
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`Invalid regular expression "${pattern}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

type ExampleCheck = (label: string, re: RegExp, examples: { match: string[]; noMatch: string[] }) => void;

/**
 * Throws when an example disagrees with the pattern it documents. Examples of added matchers run in the isolated worker, with a
 * time limit: the pattern is untrusted and so is its example text. The bundled matchers run them in this thread.
 */
/** All the examples of one file together get this long; a file that needs more is refused. */
export const EXAMPLES_BUDGET_MS = 3000;

function exampleChecker(runner: IsolatedRegex | undefined, budgetMs: number): ExampleCheck {
  let spentMs = 0;
  return (label, re, examples) => {
    const texts = [...examples.match, ...examples.noMatch];
    let results: boolean[];
    if (runner) {
      if (spentMs >= budgetMs) throw new Error(`${label}: the examples of this file together ran longer than ${budgetMs} ms and were stopped`);
      const began = performance.now();
      const outcome = runner.test(texts.map(text => ({ source: re.source, flags: re.flags, text })), Math.max(20, Math.min(1000, budgetMs - spentMs)));
      spentMs += performance.now() - began;
      if (!outcome.ok) throw new Error(`${label}: the pattern ran too long on its examples and was stopped`);
      results = outcome.value;
    } else results = texts.map(text => re.test(text));
    examples.match.forEach((text, i) => { if (!results[i]) throw new Error(`${label}: example "${text}" is listed under examples.match but the pattern does not match it`); });
    examples.noMatch.forEach((text, i) => { if (results[examples.match.length + i]) throw new Error(`${label}: example "${text}" is listed under examples.noMatch but the pattern matches it`); });
  };
}

/**
 * Render a declarative `nameTemplate` against a `RegExpExecArray`.
 * Supports `${n}`, `${n:upper}`, `${n|fallback}`, and plain strings.
 */
export function renderNameTemplate(template: string, match: RegExpExecArray): string | undefined {
  const rendered = template.replace(/\$\{(\d+)(?::(upper))?(?:\|([^}]*))?\}/g, (_, idxStr: string, mod?: string, fallback?: string) => {
    const raw = match[Number(idxStr)] ?? fallback ?? "";
    return mod === "upper" ? raw.toUpperCase() : raw;
  }).trim();
  return rendered || undefined;
}

export interface CompiledMatchers {
  lineMatchers: LineMatcher[];
  pathMatchers: PathMatcher[];
  webhookNameRe?: RegExp;
}

/** Compile every pattern of a validated config, run its examples, and return the matchers. Throws on the first problem. */
function compileConfig(parsed: MatcherConfigSpec, options: CompileOptions): CompiledMatchers {
  const runner = options.trusted ? undefined : new IsolatedRegex();
  try { return compileConfigWith(parsed, options, exampleChecker(runner, options.examplesBudgetMs ?? EXAMPLES_BUDGET_MS)); } finally { runner?.close(); }
}

function compileConfigWith(parsed: MatcherConfigSpec, options: CompileOptions, checkExamples: ExampleCheck): CompiledMatchers {
  if (parsed.lineMatchers.length + parsed.pathMatchers.length > MAX_MATCHERS_PER_FILE) {
    throw new Error(`Matcher file exceeds ${MAX_MATCHERS_PER_FILE} total matchers`);
  }
  const extraOf = (label: string) => (options.trusted ? {} : { extra: { label, maxTotal: MAX_TOTAL_MATCHES_PER_MATCHER } });
  const lineMatchers: LineMatcher[] = parsed.lineMatchers.map((spec, index) => {
    const label = `lineMatchers[${index}] (${spec.kind})`;
    try {
      const lineRe = compileSafeRegex(spec.linePattern, spec.lineFlags ?? "", options);
      const pathRe = spec.pathPattern ? compileSafeRegex(spec.pathPattern, spec.pathFlags ?? "", options) : undefined;
      const stopRe = spec.stopPattern ? compileSafeRegex(spec.stopPattern, spec.stopFlags ?? "", options) : undefined;
      checkExamples(label, lineRe, spec.examples);
      const template = spec.nameTemplate;
      return {
        kind: spec.kind as UnitKind,
        ...(spec.exts ? { exts: spec.exts } : {}),
        ...(pathRe ? { pathRe } : {}),
        lineRe,
        ...(stopRe ? { stopRe } : {}),
        ...(spec.perFile !== undefined ? { perFile: spec.perFile } : {}),
        ...(template !== undefined ? { name: (m: RegExpExecArray) => renderNameTemplate(template, m) } : {}),
        ...extraOf(label),
      };
    } catch (error) { if (error instanceof IsolatedWorkerUnavailableError) throw error; throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  const pathMatchers: PathMatcher[] = parsed.pathMatchers.map((spec, index) => {
    const label = `pathMatchers[${index}] (${spec.kind})`;
    try {
      const pathRe = compileSafeRegex(spec.pathPattern, spec.pathFlags ?? "", options);
      checkExamples(label, pathRe, spec.examples);
      return { kind: spec.kind as UnitKind, pathRe, name: spec.name, ...extraOf(label) };
    } catch (error) { if (error instanceof IsolatedWorkerUnavailableError) throw error; throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  let webhookNameRe: RegExp | undefined;
  if (parsed.webhookNamePattern) {
    if (!parsed.webhookNameExamples) throw new Error("webhookNamePattern needs webhookNameExamples (match and noMatch)");
    webhookNameRe = compileSafeRegex(parsed.webhookNamePattern, parsed.webhookNameFlags ?? "", options);
    checkExamples("webhookNamePattern", webhookNameRe, parsed.webhookNameExamples);
  } else if (parsed.webhookNameExamples) throw new Error("webhookNameExamples without webhookNamePattern");
  return { lineMatchers, pathMatchers, ...(webhookNameRe ? { webhookNameRe } : {}) };
}

/**
 * Parse and validate matcher data. Every matcher must carry examples, and they are run here. Without `trusted` (every operator
 * and repository file) the patterns may not use lookbehind and the matchers are marked as extras, which the scan caps.
 */
export function parseMatcherConfig(text: string, format: "yaml" | "json", options: CompileOptions = {}): CompiledMatchers {
  const raw = format === "json" ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 0 });
  const parsed = MatcherConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(describeMatcherIssues(parsed.error));
  return compileConfig(parsed.data, options);
}

/** The first few schema problems as `field.path: message`, in place of zod's raw issue array. */
function describeMatcherIssues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  const shown = error.issues.slice(0, 5).map(issue => `${issue.path.map(String).join(".") || "(file)"}: ${issue.message}`);
  const more = error.issues.length - shown.length;
  return [...shown, ...(more > 0 ? [`... and ${more} more`] : [])].join("; ");
}

/**
 * Format model-proposed matcher candidates as a reviewable YAML file. The proposal passes the same checks an operator file does
 * (safe patterns, examples that agree with them), so what is written is always loadable; it is never loaded on its own.
 */
export function formatProposedMatchersYaml(spec: MatcherProposal): string {
  const validated = MatcherConfigSchema.parse({ version: 1, ...spec });
  compileConfig(validated, {});
  return `# Proposed entry-point matchers. Review them, then move the file to .0/matchers.yaml or pass it with --matchers.\n${stringifyYaml(validated)}`;
}
