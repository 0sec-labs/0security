/** Small, dependency-free text scores. All deterministic, all pure, all bounded by an input cap the caller enforces. */
import { porterStem } from "./stem.js";

/** Longest text (in characters, or words for the overlap scores) a score is computed over. 2,000 x 2,000 keeps edit distance near 4 million steps. */
export const SCORE_CAP = 2000;

export const words = (text: string): string[] => text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*/gu) ?? [];

/** Edit distance over characters (insert, delete, substitute), two rows of memory. */
export function levenshtein(a: string, b: string): number {
  const x = [...a], y = [...b];
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[y.length]!;
}

const ngrams = (tokens: readonly string[], n: number): Map<string, number> => {
  const counts = new Map<string, number>();
  for (let i = 0; i + n <= tokens.length; i++) { const key = tokens.slice(i, i + n).join(" "); counts.set(key, (counts.get(key) ?? 0) + 1); }
  return counts;
};
const overlap = <K>(candidate: Map<K, number>, reference: Map<K, number>): number => { let n = 0; for (const [key, count] of candidate) n += Math.min(count, reference.get(key) ?? 0); return n; };

/** ROUGE-N F1 between a candidate and one reference: the harmonic mean of n-gram precision and recall. 0 when either side has fewer than n words. */
export function rougeN(candidate: string, reference: string, n = 1): number {
  const c = ngrams(words(candidate), n), r = ngrams(words(reference), n);
  const cTotal = [...c.values()].reduce((s, v) => s + v, 0), rTotal = [...r.values()].reduce((s, v) => s + v, 0);
  if (!cTotal || !rTotal) return 0;
  const hit = overlap(c, r);
  if (!hit) return 0;
  const precision = hit / cTotal, recall = hit / rTotal;
  return (2 * precision * recall) / (precision + recall);
}

/**
 * Sentence BLEU: the geometric mean of clipped 1 to 4-gram precisions (fewer orders when the candidate is shorter than four words)
 * times the brevity penalty, against one or several references. No smoothing: a missing n-gram order scores 0.
 */
export function bleu(candidate: string, references: readonly string[]): number {
  const c = words(candidate), refs = references.map(words).filter(r => r.length);
  if (!c.length || !refs.length) return 0;
  const orders = Math.min(4, c.length);
  let logSum = 0;
  for (let n = 1; n <= orders; n++) {
    const cand = ngrams(c, n);
    const total = Math.max(c.length - n + 1, 0);
    let clipped = 0;
    for (const [key, count] of cand) clipped += Math.min(count, Math.max(...refs.map(r => ngrams(r, n).get(key) ?? 0)));
    if (!clipped || !total) return 0;
    logSum += Math.log(clipped / total);
  }
  const closest = refs.map(r => r.length).reduce((best, len) => Math.abs(len - c.length) < Math.abs(best - c.length) || (Math.abs(len - c.length) === Math.abs(best - c.length) && len < best) ? len : best);
  const penalty = c.length >= closest ? 1 : Math.exp(1 - closest / c.length);
  return penalty * Math.exp(logSum / orders);
}

const fMeasure = (hit: number, candidateTotal: number, referenceTotal: number): number => {
  if (!hit || !candidateTotal || !referenceTotal) return 0;
  const precision = hit / candidateTotal, recall = hit / referenceTotal;
  return (2 * precision * recall) / (precision + recall);
};

/** Length of the longest common subsequence of two word lists, two rows of memory. */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const row = [0];
    for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!);
    prev = row;
  }
  return prev[b.length]!;
}

/** ROUGE-L F1 between a candidate and one reference: precision and recall of the longest common word subsequence (in order, gaps allowed). */
export function rougeL(candidate: string, reference: string): number {
  const c = words(candidate), r = words(reference);
  return fMeasure(c.length && r.length ? lcsLength(c, r) : 0, c.length, r.length);
}

/** Most words per side `rouge-s` scores: 1,000 words are about 500,000 skip-bigrams. */
export const ROUGE_S_WORD_CAP = 1000;

/** Every ordered word pair (a before b, any gap), counted. Words become numbers so a pair is one numeric key. */
function skipBigrams(tokens: readonly string[], ids: Map<string, number>): Map<number, number> {
  const coded = tokens.map(t => { let id = ids.get(t); if (id === undefined) { id = ids.size; ids.set(t, id); } return id; });
  const counts = new Map<number, number>();
  for (let i = 0; i < coded.length; i++) for (let j = i + 1; j < coded.length; j++) { const key = coded[i]! * 2 * ROUGE_S_WORD_CAP + coded[j]!; counts.set(key, (counts.get(key) ?? 0) + 1); }
  return counts;
}

/**
 * ROUGE-S F1 (skip-bigram co-occurrence, Lin 2004) between a candidate and one reference: every in-order word pair with any gap
 * counts. Undefined when either side has more than ROUGE_S_WORD_CAP words, 0 when either has fewer than two.
 */
export function rougeS(candidate: string, reference: string): number | undefined {
  const c = words(candidate), r = words(reference);
  if (c.length > ROUGE_S_WORD_CAP || r.length > ROUGE_S_WORD_CAP) return undefined;
  if (c.length < 2 || r.length < 2) return 0;
  const ids = new Map<string, number>();
  const cs = skipBigrams(c, ids), rs = skipBigrams(r, ids);
  return fMeasure(overlap(cs, rs), (c.length * (c.length - 1)) / 2, (r.length * (r.length - 1)) / 2);
}

/**
 * Sentence GLEU (Google BLEU, Wu et al. 2016): over all 1 to 4-grams, the matched count divided by the larger of the candidate's
 * and the reference's n-gram totals, which is the minimum of precision and recall. The best score over the references.
 */
export function gleu(candidate: string, references: readonly string[]): number {
  const c = words(candidate);
  if (!c.length) return 0;
  return Math.max(0, ...references.map(words).map(r => {
    let hit = 0, cTotal = 0, rTotal = 0;
    for (let n = 1; n <= 4; n++) {
      hit += overlap(ngrams(c, n), ngrams(r, n));
      cTotal += Math.max(c.length - n + 1, 0); rTotal += Math.max(r.length - n + 1, 0);
    }
    const total = Math.max(cTotal, rTotal);
    return total ? hit / total : 0;
  }));
}

export interface MeteorParams { alpha?: number; beta?: number; gamma?: number }

/** Pairs each unmatched candidate word with the first unmatched reference word equal to it under `key`, left to right. Returns [candidate index, reference index] pairs. */
function align(c: readonly string[], r: readonly string[], key: (word: string) => string, usedC: boolean[], usedR: boolean[]): [number, number][] {
  const free = new Map<string, number[]>();
  r.forEach((word, j) => { if (usedR[j]) return; const k = key(word); free.set(k, [...(free.get(k) ?? []), j]); });
  const pairs: [number, number][] = [];
  c.forEach((word, i) => {
    if (usedC[i]) return;
    const j = free.get(key(word))?.shift();
    if (j === undefined) return;
    usedC[i] = true; usedR[j] = true; pairs.push([i, j]);
  });
  return pairs;
}

/**
 * METEOR (Banerjee and Lavie 2005) with the exact and the Porter-stem stages, no synonym stage (no WordNet): words are aligned
 * exactly first, then by stem; Fmean = P R / (alpha P + (1 - alpha) R), times 1 - gamma (chunks / matches)^beta, where a chunk is a
 * run of matches adjacent in both texts. Defaults alpha 0.9, beta 3, gamma 0.5. The best score over the references.
 */
export function meteor(candidate: string, references: readonly string[], params: MeteorParams = {}): number {
  const alpha = params.alpha ?? 0.9, beta = params.beta ?? 3, gamma = params.gamma ?? 0.5;
  const c = words(candidate);
  if (!c.length) return 0;
  return Math.max(0, ...references.map(words).map(r => {
    if (!r.length) return 0;
    const usedC = c.map(() => false), usedR = r.map(() => false);
    const pairs = [...align(c, r, word => word, usedC, usedR), ...align(c, r, porterStem, usedC, usedR)].sort((a, b) => a[0] - b[0]);
    if (!pairs.length) return 0;
    const precision = pairs.length / c.length, recall = pairs.length / r.length;
    const fmean = (precision * recall) / (alpha * precision + (1 - alpha) * recall);
    let chunks = 1;
    for (let i = 1; i < pairs.length; i++) if (pairs[i]![0] !== pairs[i - 1]![0] + 1 || pairs[i]![1] !== pairs[i - 1]![1] + 1) chunks++;
    return fmean * (1 - gamma * (chunks / pairs.length) ** beta);
  }));
}

/** Offline lexical similarity: cosine of tf-idf vectors (sublinear tf, smoothed idf over the compared texts) of a candidate against each reference; the best one. */
export function lexicalSimilarity(candidate: string, references: readonly string[]): number {
  const docs = [candidate, ...references].map(words);
  const df = new Map<string, number>();
  for (const doc of docs) for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);
  const vector = (doc: string[]): Map<string, number> => {
    const tf = new Map<string, number>();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    return new Map([...tf].map(([term, count]) => [term, (1 + Math.log(count)) * (Math.log((docs.length + 1) / (df.get(term)! + 1)) + 1)]));
  };
  const v0 = vector(docs[0]!);
  return Math.max(0, ...docs.slice(1).map(doc => cosine(v0, vector(doc))));
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, na = 0, nb = 0;
  for (const [term, weight] of a) { na += weight * weight; dot += weight * (b.get(term) ?? 0); }
  for (const weight of b.values()) nb += weight * weight;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Cosine of two dense vectors (embeddings). 0 when either is empty, zero or of another length. */
export function cosineDense(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na && nb ? Math.max(0, dot / Math.sqrt(na * nb)) : 0;
}
