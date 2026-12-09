/** Small, dependency-free text scores. All deterministic, all pure, all bounded by an input cap the caller enforces. */

/** Longest text (in characters, or words for the overlap scores) a score is computed over. 2,000 x 2,000 keeps edit distance near 4 million steps. */
export const SCORE_CAP = 2000;

export const words = (text: string): string[] => text.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];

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
const overlap = (candidate: Map<string, number>, reference: Map<string, number>): number => { let n = 0; for (const [key, count] of candidate) n += Math.min(count, reference.get(key) ?? 0); return n; };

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
