/**
 * When two findings are the same flaw reported twice (by two passes, two batches or two runs).
 *
 * Deliberately conservative. Two findings are one flaw only when ALL of these hold:
 * - the same file, and cited lines that overlap (or are identical);
 * - the same category (after the shared normalizer), and, when both carry a CWE, a shared CWE;
 * - titles that read alike: similarity of at least 0.5 when both carry a CWE, 0.6 when either lacks one;
 * - no differing "via / in / through ..." tail: "command injection via filename" and "via branch argument" are two flaws.
 * Different categories or CWEs never merge, close but not overlapping lines never merge, and the place alone never merges.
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

/** What is compared about one finding, worked out once. */
export interface PreparedFlaw { input: SimilarityInput; category: string; cwes: Set<number>; tokens: Set<string>; tail: Set<string> }
export function prepareFlaw(input: SimilarityInput): PreparedFlaw {
  return { input, category: comparableCategory(input), cwes: cwesOf(input), tokens: titleTokens(input.title), tail: tailTokens(input.title) };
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
  if (a.category !== b.category) return false;
  const bothCwe = a.cwes.size > 0 && b.cwes.size > 0;
  if (bothCwe && disjoint(a.cwes, b.cwes)) return false;
  if (a.tail.size > 0 && b.tail.size > 0 && disjoint(a.tail, b.tail)) return false;
  const similarity = jaccard(a.tokens, b.tokens);
  return similarity >= (bothCwe ? SAME_CWE_TITLE_SIMILARITY : NO_CWE_TITLE_SIMILARITY);
}

/** Same flaw: see the rules at the top of this file. */
export function sameFlaw(a: SimilarityInput, b: SimilarityInput, _options: { minOverlapTitle?: number; nearWithoutTitle?: boolean } = {}): boolean {
  return sameFlawPrepared(prepareFlaw(a), prepareFlaw(b));
}
