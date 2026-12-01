/**
 * Declarative schema, safe-regex validation, and YAML/JSON loader for entry-point matchers.
 * Matchers stay pure data — never executable code.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

export const UNIT_KINDS = ["http-route", "webhook", "queue-consumer", "cron", "cli-main", "deserialization", "file-upload", "exec", "other"] as const;
export type UnitKind = typeof UNIT_KINDS[number];
export const isEntryPointKind = (kind: UnitKind): boolean => kind !== "other";

export interface LineMatcher {
  kind: UnitKind;
  exts?: readonly string[];
  pathRe?: RegExp;
  lineRe: RegExp;
  perFile?: number;
  name?: (match: RegExpExecArray) => string | undefined;
  stopRe?: RegExp;
}

export interface PathMatcher {
  kind: UnitKind;
  pathRe: RegExp;
  name: string;
}

export const MAX_MATCHERS_PER_FILE = 200;
export const MAX_PER_FILE_MATCHES = 50;
export const MAX_PATTERN_LENGTH = 512;
export const MAX_MATCHER_FILE_BYTES = 256 * 1024;

const UnitKindSchema = z.enum(UNIT_KINDS);

const LineMatcherSpecSchema = z.object({
  kind: UnitKindSchema,
  exts: z.array(z.string().min(1).max(16)).max(40).optional(),
  pathPattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  pathFlags: z.string().regex(/^[imu]*$/).optional(),
  linePattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
  lineFlags: z.string().regex(/^[imu]*$/).optional(),
  stopPattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  stopFlags: z.string().regex(/^[imu]*$/).optional(),
  perFile: z.number().int().min(1).max(MAX_PER_FILE_MATCHES).optional(),
  nameTemplate: z.string().max(120).optional(),
});

const PathMatcherSpecSchema = z.object({
  kind: UnitKindSchema,
  pathPattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
  pathFlags: z.string().regex(/^[imu]*$/).optional(),
  name: z.string().min(1).max(120),
});

export const MatcherConfigSchema = z.object({
  version: z.literal(1).default(1),
  webhookNamePattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
  webhookNameFlags: z.string().regex(/^[imu]*$/).optional(),
  lineMatchers: z.array(LineMatcherSpecSchema).max(MAX_MATCHERS_PER_FILE).default([]),
  pathMatchers: z.array(PathMatcherSpecSchema).max(MAX_MATCHERS_PER_FILE).default([]),
});

export type MatcherConfigSpec = z.infer<typeof MatcherConfigSchema>;

const UNSAFE_REGEX_CHECKS: ReadonlyArray<{ re: RegExp; why: string }> = [
  { re: /\([^)]*(?:[+*]|\{\d+,\s*\d*\})[^)]*\)\s*(?:[+*]|\{\d+,)/, why: "nested quantifier" },
  { re: /(?:[+*]|\{\d+,\s*\d*\})\s*(?:[+*]|\{\d+,)/, why: "adjacent quantifiers" },
  { re: /\\[1-9]/, why: "backreference" },
  { re: /\(\?<[=!]/, why: "lookbehind assertion" },
];

/** Compile a regex pattern after rejecting ReDoS-prone constructs and invalid flags. */
export function compileSafeRegex(pattern: string, flags = ""): RegExp {
  if (!pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Matcher pattern must be 1..${MAX_PATTERN_LENGTH} characters`);
  }
  if (!/^[imu]*$/.test(flags)) {
    throw new Error(`Unsupported regex flags "${flags}" (allowed: i, m, u)`);
  }
  for (const check of UNSAFE_REGEX_CHECKS) {
    if (check.re.test(pattern)) {
      throw new Error(`Unsafe regular expression (${check.why}): ${pattern}`);
    }
  }
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`Invalid regular expression "${pattern}": ${error instanceof Error ? error.message : String(error)}`);
  }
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

export function parseMatcherConfig(text: string, format: "yaml" | "json"): CompiledMatchers {
  const raw = format === "json" ? JSON.parse(text) : parseYaml(text);
  const parsed = MatcherConfigSchema.parse(raw);
  if (parsed.lineMatchers.length + parsed.pathMatchers.length > MAX_MATCHERS_PER_FILE) {
    throw new Error(`Matcher file exceeds ${MAX_MATCHERS_PER_FILE} total matchers`);
  }
  const lineMatchers: LineMatcher[] = parsed.lineMatchers.map(spec => {
    const lineRe = compileSafeRegex(spec.linePattern, spec.lineFlags ?? "");
    const pathRe = spec.pathPattern ? compileSafeRegex(spec.pathPattern, spec.pathFlags ?? "") : undefined;
    const stopRe = spec.stopPattern ? compileSafeRegex(spec.stopPattern, spec.stopFlags ?? "") : undefined;
    const template = spec.nameTemplate;
    return {
      kind: spec.kind as UnitKind,
      ...(spec.exts ? { exts: spec.exts } : {}),
      ...(pathRe ? { pathRe } : {}),
      lineRe,
      ...(stopRe ? { stopRe } : {}),
      ...(spec.perFile !== undefined ? { perFile: spec.perFile } : {}),
      ...(template !== undefined ? { name: (m: RegExpExecArray) => renderNameTemplate(template, m) } : {}),
    };
  });
  const pathMatchers: PathMatcher[] = parsed.pathMatchers.map(spec => ({
    kind: spec.kind as UnitKind,
    pathRe: compileSafeRegex(spec.pathPattern, spec.pathFlags ?? ""),
    name: spec.name,
  }));
  const webhookNameRe = parsed.webhookNamePattern
    ? compileSafeRegex(parsed.webhookNamePattern, parsed.webhookNameFlags ?? "")
    : undefined;
  return { lineMatchers, pathMatchers, ...(webhookNameRe ? { webhookNameRe } : {}) };
}

export function loadMatcherFile(filePath: string): CompiledMatchers {
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_MATCHER_FILE_BYTES) {
    throw new Error(`Matcher file must be a regular file <= ${MAX_MATCHER_FILE_BYTES} bytes: ${filePath}`);
  }
  const format = filePath.endsWith(".json") ? "json" : "yaml";
  return parseMatcherConfig(readFileSync(filePath, "utf8"), format);
}

const REPO_MATCHER_CANDIDATES = [".0/matchers.yaml", ".0/matchers.yml", ".0/matchers.json"] as const;

/** Load operator-owned per-repository matchers under `.0/matchers.{yaml,yml,json}` if present. */
export function loadRepoMatchers(root: string): CompiledMatchers | undefined {
  for (const rel of REPO_MATCHER_CANDIDATES) {
    const abs = join(root, rel);
    if (existsSync(abs)) return loadMatcherFile(abs);
  }
  return undefined;
}

/** Format model-proposed matcher candidates as a reviewable YAML file (never auto-loaded). */
export function formatProposedMatchersYaml(spec: Omit<MatcherConfigSpec, "version">): string {
  const validated = MatcherConfigSchema.parse({ version: 1, ...spec });
  return `# Proposed entry-point matchers (review before moving to .0/matchers.yaml)\n${stringifyYaml(validated)}`;
}
