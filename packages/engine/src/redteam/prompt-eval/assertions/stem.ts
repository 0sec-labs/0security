/**
 * The Porter stemmer (M. F. Porter, "An algorithm for suffix stripping", 1980), written from the published algorithm, for the stem
 * stage of `meteor`. English only, lower-case input. It reduces related forms to one stem ("running" and "runs" to "run",
 * "generalization" to "gener"); the stems are not always words. Pure and bounded by the word length.
 */

const VOWELS = "aeiou";

/** A consonant is a letter other than a, e, i, o, u, and other than a y that follows a consonant. */
function consonant(w: string, i: number): boolean {
  const ch = w[i]!;
  if (VOWELS.includes(ch)) return false;
  if (ch === "y") return i === 0 || !consonant(w, i - 1);
  return true;
}

/** m, the number of vowel-consonant sequences in a stem: [C](VC)^m[V]. */
function measure(stem: string): number {
  let m = 0, i = 0;
  const n = stem.length;
  while (i < n && consonant(stem, i)) i++;
  while (i < n) {
    while (i < n && !consonant(stem, i)) i++;
    if (i >= n) break;
    m++;
    while (i < n && consonant(stem, i)) i++;
  }
  return m;
}

const hasVowel = (stem: string): boolean => [...stem].some((_, i) => !consonant(stem, i));
const doubleConsonant = (w: string): boolean => w.length >= 2 && w[w.length - 1] === w[w.length - 2] && consonant(w, w.length - 1);
/** *o: the stem ends consonant-vowel-consonant, and the last consonant is not w, x or y. */
const cvc = (w: string): boolean => w.length >= 3 && consonant(w, w.length - 3) && !consonant(w, w.length - 2) && consonant(w, w.length - 1) && !"wxy".includes(w[w.length - 1]!);

/** Replaces the first listed suffix the word ends with, when the remaining stem meets `ok`. Only the first match is tried. */
function replaceSuffix(word: string, rules: readonly (readonly [string, string])[], ok: (stem: string, suffix: string) => boolean): string {
  for (const [suffix, replacement] of rules) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, word.length - suffix.length);
    return ok(stem, suffix) ? stem + replacement : word;
  }
  return word;
}

const STEP2: readonly (readonly [string, string])[] = [
  ["ational", "ate"], ["tional", "tion"], ["enci", "ence"], ["anci", "ance"], ["izer", "ize"], ["bli", "ble"], ["alli", "al"], ["entli", "ent"],
  ["eli", "e"], ["ousli", "ous"], ["ization", "ize"], ["ation", "ate"], ["ator", "ate"], ["alism", "al"], ["iveness", "ive"], ["fulness", "ful"],
  ["ousness", "ous"], ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"], ["logi", "log"],
];
const STEP3: readonly (readonly [string, string])[] = [["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"], ["ical", "ic"], ["ful", ""], ["ness", ""]];
const STEP4 = ["al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement", "ment", "ent", "ion", "ou", "ism", "ate", "iti", "ous", "ive", "ize"].map(s => [s, ""] as const)
  // A longer suffix must be tried before a shorter one it ends with.
  .sort((a, b) => b[0].length - a[0].length);

export function porterStem(input: string): string {
  let w = input;
  if (w.length <= 2 || !/^[a-z]+$/.test(w)) return w;

  // Step 1a: plurals.
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (!w.endsWith("ss") && w.endsWith("s")) w = w.slice(0, -1);

  // Step 1b: -eed, -ed, -ing.
  if (w.endsWith("eed")) { if (measure(w.slice(0, -3)) > 0) w = w.slice(0, -1); }
  else {
    const suffix = w.endsWith("ed") ? "ed" : w.endsWith("ing") ? "ing" : undefined;
    if (suffix && hasVowel(w.slice(0, -suffix.length))) {
      w = w.slice(0, -suffix.length);
      if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e";
      else if (doubleConsonant(w) && !"lsz".includes(w[w.length - 1]!)) w = w.slice(0, -1);
      else if (measure(w) === 1 && cvc(w)) w += "e";
    }
  }

  // Step 1c: a y after a vowel-holding stem becomes i.
  if (w.endsWith("y") && hasVowel(w.slice(0, -1))) w = `${w.slice(0, -1)}i`;

  w = replaceSuffix(w, STEP2, stem => measure(stem) > 0);
  w = replaceSuffix(w, STEP3, stem => measure(stem) > 0);
  w = replaceSuffix(w, STEP4, (stem, suffix) => measure(stem) > 1 && (suffix !== "ion" || stem.endsWith("s") || stem.endsWith("t")));

  // Step 5: a final e, and a final double l.
  if (w.endsWith("e")) { const stem = w.slice(0, -1), m = measure(stem); if (m > 1 || (m === 1 && !cvc(stem))) w = stem; }
  if (measure(w) > 1 && doubleConsonant(w) && w.endsWith("l")) w = w.slice(0, -1);
  return w;
}
