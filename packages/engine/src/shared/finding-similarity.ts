/**
 * When two findings are the same flaw reported twice (by two passes, two batches or two runs).
 *
 * Deliberately conservative. Two findings are one flaw only when ALL of these hold:
 * - the same file, and cited lines that overlap (or are identical);
 * - the same category (after the shared normalizer), and, when both carry a CWE, a shared CWE;
 * - titles that read alike: similarity of at least 0.5 when both carry a CWE, 0.6 when either lacks one;
 * - no differing "via / in / through ..." tail: "command injection via filename" and "via branch argument" are two flaws.
 * Different categories or CWEs never merge, close but not overlapping lines never merge, and the place alone never merges.
 *
 * Titles that name different routes or CamelCase products (`/cia/quiz`, `WebWolf`) are never one flaw, and a subject only one title names
 * must appear in the other finding's file path, description or evidence.
 *
 * Further rules find the same root cause worded differently. Both still need the same file, overlapping lines
 * and no differing "via / in ..." tail; neither lets the place alone decide:
 * - one site: the very same cited lines (a range of at most 60 lines), the same category and a shared CWE;
 * - overlapping site: overlapping lines, the same category, a shared CWE and two shared title words (no CWE: the same lines and three words);
 * - one sink: the same category (or two categories of one family, such as a hardcoded secret filed as weak randomness),
 *   at least two title words in common and at least three code identifiers in common (see `codeTokens`).
 * A merge hides no finding: the survivor lists the ids and titles it absorbed and every report shows them.
 */
import { classifyFinding } from "./finding-category.js";

export interface SimilarityInput {
  title: string;
  category: string;
  description?: string;
  /** CWE ids the finding carries, if any ("CWE-89"). Also read from a "CWE: ..." tag in `evidenceAnalysis`. */
  cwe?: readonly string[];
  evidenceAnalysis?: string;
  /** The request and response of the evidence: where a model names the code it read. */
  evidenceText?: string;
  location?: { path: string; startLine: number; endLine?: number };
}

const STOP = new Set(["a", "an", "the", "in", "on", "of", "to", "via", "by", "for", "and", "or", "is", "are", "can", "may", "that", "with", "from", "into", "at", "as", "be", "any", "all", "allows", "allow", "permits", "permit", "enables", "enable", "leads", "lead", "lets", "let", "unauthenticated", "authenticated", "public", "user", "users"]);

const stem = (word: string): string => word.replace(/ies$/, "y").replace(/(ing|ed|es|s)$/, "");

/** The words of a title that carry meaning, lowercased and lightly stemmed. */
export function titleTokens(title: string): Set<string> {
  const out = new Set<string>();
  for (const word of title.toLowerCase().split(/[^a-z0-9$]+/)) if (word.length > 1 && !STOP.has(word)) out.add(stem(word));
  return out;
}

/** Share of meaningful title words two titles have in common (Jaccard), 0 to 1. */
export function titleSimilarity(a: string, b: string): number {
  const x = titleTokens(a), y = titleTokens(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared);
}

function cwesOf(input: SimilarityInput): Set<number> {
  const out = new Set<number>();
  const take = (text: string): void => { for (const m of text.matchAll(/cwe[-_/ :]*0*(\d{1,5})\b/gi)) out.add(Number(m[1])); };
  for (const value of input.cwe ?? []) take(value);
  if (input.evidenceAnalysis) take(input.evidenceAnalysis.slice(0, 400));
  return out;
}

/** The category a finding is compared under: the same normalizer a new finding goes through. */
export function comparableCategory(input: SimilarityInput): string {
  return classifyFinding({ category: input.category, title: input.title, description: input.description, cwe: [...cwesOf(input)].map(n => `CWE-${n}`) }).category;
}

/** True when the cited lines overlap (gap 0) or lie within `gap` lines of each other. Same file only. */
export function linesWithin(a: NonNullable<SimilarityInput["location"]>, b: NonNullable<SimilarityInput["location"]>, gap: number): boolean {
  if (a.path !== b.path) return false;
  const aEnd = a.endLine !== undefined && a.endLine >= a.startLine ? a.endLine : a.startLine;
  const bEnd = b.endLine !== undefined && b.endLine >= b.startLine ? b.endLine : b.startLine;
  return a.startLine <= bEnd + gap && b.startLine <= aEnd + gap;
}

/** Title similarity two findings of different categories of one family need. */
export const FAMILY_TITLE_SIMILARITY = 0.6;
/** The least title similarity the overlapping-site rule asks for. */
export const OVERLAP_TITLE_SIMILARITY = 0.25;
/** Title similarity two findings with a shared CWE need. */
export const SAME_CWE_TITLE_SIMILARITY = 0.5;
/** Title similarity two findings need when either has no CWE to compare. */
export const NO_CWE_TITLE_SIMILARITY = 0.6;

const PREPOSITION = /\b(?:via|through|using|in|from|at|by|on|with)\b/gi;
/** The meaningful words after the last "via / in / through ..." of a title: what it names as the parameter or place. */
function tailTokens(title: string): Set<string> {
  const parts = title.split(PREPOSITION);
  return parts.length > 1 ? titleTokens(parts[parts.length - 1]!) : new Set();
}

/** Categories one root cause is filed under by different runs: a hardcoded key is also reported as weak randomness or crypto misuse. */
const CATEGORY_FAMILIES: readonly (readonly string[])[] = [["hardcoded-secret", "insecure-randomness", "crypto-misuse"], ["broken-access-control", "broken-authentication", "information-disclosure"]];
const sameFamily = (a: string, b: string): boolean => CATEGORY_FAMILIES.some(family => family.includes(a) && family.includes(b));
/** What findings are bucketed by before they are compared: the category, or the first category of its family. */
export const categoryFamily = (category: string): string => CATEGORY_FAMILIES.find(family => family.includes(category))?.[0] ?? category;
/** The longest range two findings may both cite for "the very same lines" to say anything about one site. */
const SITE_MAX_LINES = 60;
const CODE_TOKEN = /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[a-z][a-z0-9]*_[a-z0-9_]+\b|\b[A-Z]{6,}\b/g;
/** File names and host names look like dotted code and say nothing about a sink. */
const NOT_CODE = /\.(?:java|kt|ts|tsx|js|jsx|mjs|py|go|rb|php|cs|md|html|yml|yaml|json|xml|com|org|io|net)$/i;

/**
 * Identifiers a model quotes from the code a finding is about: calls and members (`path.resolve`), camelCase and
 * snake_case names, UPPER_SNAKE constants and long upper-case names. Two findings that quote the same handful of them are about the same sink.
 * Lowercased; words of a title and plain prose never count.
 */
export function codeTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(CODE_TOKEN)) {
    const token = match[0].replace(/^\.|\.$/g, "");
    if (token.length >= 6 && !NOT_CODE.test(token)) out.add(token.toLowerCase());
  }
  return out;
}

const ROUTE = /(?:^|[\s(])((?:\/[A-Za-z0-9_{}.-]+)+)/g;
const PRODUCT_NAME = /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g;
/**
 * What a title names as its subject: routes (`/northstar/go`) and CamelCase names (`WebWolf`, `GoatBank`), lowercased.
 * Two findings whose titles name different subjects are about different endpoints or products, whatever else they share.
 */
export function namedSubjects(title: string): Set<string> {
  const { routes, names } = subjectClasses(title);
  return new Set([...routes, ...names]);
}
function subjectClasses(title: string): { routes: Set<string>; names: Set<string> } {
  const routes = new Set<string>(), names = new Set<string>();
  for (const match of title.matchAll(ROUTE)) routes.add(match[1]!.toLowerCase().replace(/\/+$/, ""));
  for (const match of title.matchAll(PRODUCT_NAME)) names.add(match[0].toLowerCase());
  return { routes, names };
}

/** What is compared about one finding, worked out once. */
export interface PreparedFlaw { input: SimilarityInput; category: string; cwes: Set<number>; tokens: Set<string>; tail: Set<string>; code: Set<string>; subjects: Set<string>; classes: { routes: Set<string>; names: Set<string> }; text: string }
export function prepareFlaw(input: SimilarityInput): PreparedFlaw {
  const text = [input.location?.path, input.description, input.evidenceText, input.evidenceAnalysis].filter(Boolean).join("\n").toLowerCase();
  return { input, category: comparableCategory(input), cwes: cwesOf(input), tokens: titleTokens(input.title), tail: tailTokens(input.title), code: codeTokens([input.description, input.evidenceText, input.evidenceAnalysis].filter(Boolean).join("\n")), subjects: namedSubjects(input.title), classes: subjectClasses(input.title), text };
}
/**
 * Titles that name different endpoints or products are different findings. A subject only one title names must at least
 * appear in the other finding's file path, description or evidence, or the two are about different things.
 */
function subjectsConflict(a: PreparedFlaw, b: PreparedFlaw): boolean {
  // Routes and product names are separate classes: a shared route does not excuse a different product, nor the reverse.
  for (const kind of ["routes", "names"] as const) {
    const left = a.classes[kind], right = b.classes[kind];
    if (left.size && right.size) {
      const onlyLeft = [...left].some(subject => !right.has(subject)), onlyRight = [...right].some(subject => !left.has(subject));
      if (onlyLeft && onlyRight) return true;
    } else if (left.size || right.size) {
      const [named, other] = left.size ? [left, b] : [right, a];
      if (![...named].some(subject => other.text.includes(subject))) return true;
    }
  }
  return false;
}
const jaccard = <T,>(x: ReadonlySet<T>, y: ReadonlySet<T>): number => {
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared);
};
const disjoint = <T,>(x: ReadonlySet<T>, y: ReadonlySet<T>): boolean => { for (const word of x) if (y.has(word)) return false; return true; };

/** The same flaw, from findings prepared once (the form a big merge uses). */
export function sameFlawPrepared(a: PreparedFlaw, b: PreparedFlaw): boolean {
  const left = a.input.location, right = b.input.location;
  if (!left || !right || left.path !== right.path || !linesWithin(left, right, 0)) return false;
  const bothCwe = a.cwes.size > 0 && b.cwes.size > 0;
  const sameCategory = a.category === b.category;
  if (!sameCategory && !sameFamily(a.category, b.category)) return false;
  if (sameCategory && bothCwe && disjoint(a.cwes, b.cwes)) return false;
  if (a.tail.size > 0 && b.tail.size > 0 && disjoint(a.tail, b.tail)) return false;
  if (subjectsConflict(a, b)) return false;
  if (sameCategory && jaccard(a.tokens, b.tokens) >= (bothCwe ? SAME_CWE_TITLE_SIMILARITY : NO_CWE_TITLE_SIMILARITY)) return true;
  // One family, two category labels (an access flaw filed as authentication): the titles must then read very much alike.
  if (!sameCategory && jaccard(a.tokens, b.tokens) >= FAMILY_TITLE_SIMILARITY) return true;
  return sameSite(a, b, sameCategory, bothCwe) || overlappingSite(a, b, sameCategory, bothCwe) || sameSink(a, b);
}

const rangeOf = (flaw: PreparedFlaw): [number, number] => { const l = flaw.input.location!; return [l.startLine, l.endLine !== undefined && l.endLine >= l.startLine ? l.endLine : l.startLine]; };
/** The very same short range, the same category and a CWE both carry: one site, however the titles are worded. */
function sameSite(a: PreparedFlaw, b: PreparedFlaw, sameCategory: boolean, bothCwe: boolean): boolean {
  if (!sameCategory || !bothCwe || disjoint(a.cwes, b.cwes)) return false;
  const [as, ae] = rangeOf(a), [bs, be] = rangeOf(b);
  return as === bs && ae === be && ae - as < SITE_MAX_LINES;
}
/**
 * Overlapping (not identical) lines of one category, two shared title words and a CWE both carry: one site, reworded.
 * A finding with no CWE needs the very same lines and three shared title words. The title floor keeps two flaws of one handler apart.
 */
function overlappingSite(a: PreparedFlaw, b: PreparedFlaw, sameCategory: boolean, bothCwe: boolean): boolean {
  if (!sameCategory) return false;
  let shared = 0;
  for (const word of a.tokens) if (b.tokens.has(word)) shared++;
  // A route or name one title carries and the other finding cites is one more thing they have in common.
  const cited = [...a.subjects].some(subject => b.text.includes(subject)) || [...b.subjects].some(subject => a.text.includes(subject));
  if (cited) shared++;
  if (jaccard(a.tokens, b.tokens) < (cited ? OVERLAP_TITLE_SIMILARITY * 0.6 : OVERLAP_TITLE_SIMILARITY)) return false;
  if (bothCwe) return !disjoint(a.cwes, b.cwes) && shared >= 2;
  const [as, ae] = rangeOf(a), [bs, be] = rangeOf(b);
  return shared >= 3 && as === bs && ae === be && ae - as < SITE_MAX_LINES;
}
/** Overlapping lines, two shared title words and three shared code identifiers: one sink described twice. */
function sameSink(a: PreparedFlaw, b: PreparedFlaw): boolean {
  let titleShared = 0;
  for (const word of a.tokens) if (b.tokens.has(word)) titleShared++;
  if (titleShared < 2) return false;
  let shared = 0;
  for (const word of a.code) if (b.code.has(word)) shared++;
  return shared >= 3 && jaccard(a.code, b.code) >= 0.25;
}

/** Same flaw: see the rules at the top of this file. */
export function sameFlaw(a: SimilarityInput, b: SimilarityInput, _options: { minOverlapTitle?: number; nearWithoutTitle?: boolean } = {}): boolean {
  return sameFlawPrepared(prepareFlaw(a), prepareFlaw(b));
}
