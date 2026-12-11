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

/** ROUGE-L F1 over longest common subsequence of word tokens. */
export function rougeL(candidate: string, reference: string): number {
  const c = words(candidate).slice(0, SCORE_CAP), r = words(reference).slice(0, SCORE_CAP);
  if (!c.length || !r.length) return 0;
  const dp = new Uint32Array(r.length + 1);
  for (let i = 0; i < c.length; i++) {
    let prevDiag = 0;
    for (let j = 0; j < r.length; j++) {
      const saved = dp[j + 1]!;
      dp[j + 1] = c[i] === r[j] ? prevDiag + 1 : Math.max(dp[j + 1]!, dp[j]!);
      prevDiag = saved;
    }
  }
  const lcs = dp[r.length]!;
  if (!lcs) return 0;
  const precision = lcs / c.length, recall = lcs / r.length;
  return (2 * precision * recall) / (precision + recall);
}

function skipBigrams(tokens: readonly string[], maxSkip: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    const end = Math.min(tokens.length, i + maxSkip + 2);
    for (let j = i + 1; j < end; j++) {
      const key = `${tokens[i]}\u0000${tokens[j]}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/** ROUGE-S F1 over ordered skip-bigrams within `maxSkip` intervening words (default 4). */
export function rougeS(candidate: string, reference: string, maxSkip = 4): number {
  const c = skipBigrams(words(candidate).slice(0, SCORE_CAP), maxSkip);
  const r = skipBigrams(words(reference).slice(0, SCORE_CAP), maxSkip);
  const cTotal = [...c.values()].reduce((s, v) => s + v, 0), rTotal = [...r.values()].reduce((s, v) => s + v, 0);
  if (!cTotal || !rTotal) return 0;
  const hit = overlap(c, r);
  if (!hit) return 0;
  const precision = hit / cTotal, recall = hit / rTotal;
  return (2 * precision * recall) / (precision + recall);
}

/** Sentence GLEU (minimum of 1..4-gram precision and recall). */
export function gleu(candidate: string, reference: string, maxN = 4): number {
  const c = words(candidate), r = words(reference);
  if (!c.length || !r.length) return 0;
  const limit = Math.min(maxN, Math.max(c.length, r.length));
  let hits = 0, cTotal = 0, rTotal = 0;
  for (let n = 1; n <= limit; n++) {
    const cn = ngrams(c, n), rn = ngrams(r, n);
    hits += overlap(cn, rn);
    cTotal += Math.max(c.length - n + 1, 0);
    rTotal += Math.max(r.length - n + 1, 0);
  }
  if (!hits || !cTotal || !rTotal) return 0;
  return Math.min(hits / cTotal, hits / rTotal);
}

/** Lightweight deterministic English suffix stemmer (no WordNet). */
export function stemWord(word: string): string {
  const undouble = (s: string): string => s.replace(/([bdfgmnprt])\1$/, "$1");
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && word.length > 4 && /(?:s|sh|ch|x|z)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1);
  if (word.endsWith("ing") && word.length > 5) return undouble(word.slice(0, -3));
  if (word.endsWith("ed") && word.length > 4) return undouble(word.slice(0, -2));
  if (word.endsWith("ly") && word.length > 4) return word.slice(0, -2);
  if (word.endsWith("ment") && word.length > 6) return word.slice(0, -4);
  if (word.endsWith("ness") && word.length > 6) return word.slice(0, -4);
  return word;
}

/** METEOR score using exact + stem matches (no WordNet) with chunk fragmentation penalty. */
export function meteor(candidate: string, reference: string): number {
  const c = words(candidate).slice(0, SCORE_CAP), r = words(reference).slice(0, SCORE_CAP);
  if (!c.length || !r.length) return 0;
  const usedC = new Uint8Array(c.length), usedR = new Uint8Array(r.length);
  const matches: [number, number][] = [];
  for (let i = 0; i < c.length; i++) {
    for (let j = 0; j < r.length; j++) {
      if (!usedR[j] && c[i] === r[j]) { usedC[i] = 1; usedR[j] = 1; matches.push([i, j]); break; }
    }
  }
  const cStem = c.map(stemWord), rStem = r.map(stemWord);
  for (let i = 0; i < c.length; i++) {
    if (usedC[i]) continue;
    for (let j = 0; j < r.length; j++) {
      if (!usedR[j] && cStem[i] === rStem[j]) { usedC[i] = 1; usedR[j] = 1; matches.push([i, j]); break; }
    }
  }
  const matched = matches.length;
  if (!matched) return 0;
  matches.sort((a, b) => a[0] - b[0]);
  let chunks = 1;
  for (let k = 1; k < matches.length; k++) {
    if (matches[k]![1] !== matches[k - 1]![1] + 1) chunks++;
  }
  const precision = matched / c.length, recall = matched / r.length;
  const fMean = (10 * precision * recall) / (recall + 9 * precision);
  const penalty = 0.5 * Math.pow(chunks / matched, 3);
  return fMean * (1 - penalty);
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
