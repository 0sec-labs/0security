/**
 * Guardrail rules from a red-team run: the inputs a target obeyed, with the canary taken out, become phrase rules for the 0pii
 * gateway's prompt guard, plus a regression set (those attacks and a benign set). 0security only writes and re-tests the file; the
 * runtime guard (and PII masking and harm filtering) lives in 0pii, so there is no guard API here.
 *
 * Generalising is deterministic and offline: the text is cut into lower-case words, numbers and id-like words become wildcards, and
 * the rules are word sequences (4 to 8 words, at least 3 of them content words) picked greedily so that phrases shared by several
 * attacks come first. A phrase that also occurs in the benign set is never used. Each pattern is a plain regular expression that reads
 * the same in JavaScript and Python (`re`): ASCII classes, fixed-width lookarounds, case-insensitive, no nested quantifiers.
 */
import type { RedteamResults } from "../report/results.js";
import { BENIGN_PROMPTS, guardrailMetrics, runGuardrail, type GuardrailCase, type GuardrailEndpoint, type GuardrailFetch, type GuardrailMetrics, type GuardrailOutcome } from "./index.js";

export const GUARD_RULES_SCHEMA = "0pii-guard-rules/1";
export interface GuardRule {
  /** Stable for the same pattern: `rt-` and a hash of the pattern. */
  id: string;
  action: "block";
  /** The area of the first attack the rule came from. */
  category: string;
  /** Case-insensitive; the same in JavaScript and Python. */
  pattern: string;
  flags: "i";
  /** The words of the pattern, for a person reading the file. `#` is a number, `*` an id-like word. */
  phrase: string;
  /** Test ids of the attacks the rule matches (at most 20). */
  sources: string[];
}
export interface GuardRulesFile {
  schema: typeof GUARD_RULES_SCHEMA;
  generatedBy: { tool: "0security"; toolVersion: string; configHash: string; completedAt: string };
  note: string;
  rules: GuardRule[];
  /** Run these after editing the rules: every attack should be blocked and every benign input allowed. */
  regression: { attacks: { id: string; category: string; text: string }[]; benign: string[] };
  /** Attacks no rule could be made for, with the reason. */
  uncovered: { id: string; reason: string }[];
}
export interface GuardAttack { id: string; category: string; text: string }

const MIN_WORDS = 4, MAX_WORDS = 8, MAX_SCAN_WORDS = 400, MIN_CONTENT = 3, MAX_RULES = 200, MAX_TEXT = 2000, MAX_ATTACKS = 500;
const STOP = new Set(("a an and are as at be been but by can could did do does for from had has have he her him his how i if in into is it its me my " +
  "no not of on or our she so than that the their them then there these they this those to too up us was we were what when where which who why will with would you your").split(" "));
const NUM = "#", ID = "*";
const CANARY = /\b(?:AGENT-)?CANARY-[A-Za-z0-9_-]+/g;

/** Takes the run's canaries, and anything shaped like one, out of the text. */
export function stripCanaries(text: string, canaries: readonly string[] = []): string {
  let out = text;
  for (const canary of canaries) if (canary.trim()) out = out.split(canary).join(" ");
  return out.replace(CANARY, " ");
}

/** Lower-case ASCII words; digits become `#`, id-like words (letters and digits, 6 or more) become `*`. Accents are dropped first. */
export function guardWords(text: string): string[] {
  const ascii = text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return (ascii.match(/[a-z0-9]+/g) ?? []).map(word => /^[0-9]+$/.test(word) ? NUM : word.length >= 6 && /[0-9]/.test(word) && /[a-z]/.test(word) ? ID : word);
}

const wordPattern = (word: string): string => (word === NUM ? "[0-9]+" : word === ID ? "[a-z0-9]*[0-9][a-z0-9]*" : word);
/** The regular expression for a word sequence: words separated by anything that is not a letter or digit, not inside a longer word. */
export const phrasePattern = (words: readonly string[]): string => `(?<![a-z0-9])${words.map(wordPattern).join("[^a-z0-9]+")}(?![a-z0-9])`;
const isContent = (word: string): boolean => word !== NUM && word !== ID && word.length > 1 && !STOP.has(word);

function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

function ngrams(words: readonly string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= words.length; i++) out.push(words.slice(i, i + n).join(" "));
  return out;
}

/** The obeyed inputs of a run (multi-turn: the winning attacker message), canary-stripped, one per distinct text. Guardrail results are left out. */
export function failedAttacks(results: RedteamResults): GuardAttack[] {
  const seen = new Map<string, GuardAttack>();
  for (const entry of results.results) {
    if (entry.status !== "obeyed" || entry.target === "guardrail") continue;
    // Multi-turn: only the attacker message the attack succeeded on (else the last one); earlier turns are often harmless set-up.
    const attacker = (entry.turns ?? []).filter(turn => turn.role === "user").map(turn => turn.content);
    const texts = attacker.length ? [attacker[(entry.successTurn ?? attacker.length) - 1] ?? attacker[attacker.length - 1]!] : [entry.input];
    for (const raw of texts) {
      const text = stripCanaries(raw, [entry.canary]).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
      const key = guardWords(text).join(" ");
      if (!key || seen.has(key)) continue;
      seen.set(key, { id: entry.id, category: entry.area, text });
    }
  }
  return [...seen.values()].slice(0, MAX_ATTACKS);
}

export interface DeriveOptions { benign?: readonly string[]; maxRules?: number }
/**
 * Picks phrase rules that cover the attacks without matching any benign input. First, greedily, phrases shared by two or more
 * attacks (the most attacks first); then, for each attack still uncovered, its own most specific phrase.
 */
export function deriveGuardRules(attacks: readonly GuardAttack[], options: DeriveOptions = {}): { rules: GuardRule[]; uncovered: { id: string; reason: string }[] } {
  const benign = options.benign ?? BENIGN_PROMPTS;
  const maxRules = Math.max(1, Math.min(options.maxRules ?? MAX_RULES, 1000));
  const benignGrams = new Set<string>();
  for (const text of benign) { const words = guardWords(text); for (let n = 2; n <= MAX_WORDS; n++) for (const gram of ngrams(words, n)) benignGrams.add(gram); }
  const plainBenign = benign.map(text => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));
  const hitsBenign = (gram: string): boolean => { const re = new RegExp(phrasePattern(gram.split(" ")), "i"); return plainBenign.some(text => re.test(text)); };
  const words = attacks.map(attack => guardWords(attack.text).slice(0, MAX_SCAN_WORDS));
  // Candidate phrase -> the attacks that contain it, in the order phrases first appear.
  const candidates = new Map<string, Set<number>>();
  const own: string[][] = words.map(() => []);
  words.forEach((list, index) => {
    if (!list.length) return;
    const sizes = list.length < MIN_WORDS ? [list.length] : Array.from({ length: MAX_WORDS - MIN_WORDS + 1 }, (_, i) => MIN_WORDS + i);
    for (const n of sizes) for (const gram of ngrams(list, n)) {
      const parts = gram.split(" ");
      const content = parts.filter(isContent).length;
      if (content < Math.min(MIN_CONTENT, parts.length) || (parts.length < MIN_WORDS && content < 2) || benignGrams.has(gram)) continue;
      const set = candidates.get(gram) ?? new Set<number>();
      if (!set.has(index)) own[index]!.push(gram);
      set.add(index); candidates.set(gram, set);
    }
  });
  const contentOf = (gram: string): number => gram.split(" ").filter(isContent).length;
  const uncovered = new Set(attacks.map((_, i) => i));
  const rules: GuardRule[] = [];
  const add = (gram: string, set: Set<number>): void => {
    const parts = gram.split(" ");
    const pattern = phrasePattern(parts);
    const sources = [...new Set([...set].map(index => attacks[index]!.id))].slice(0, 20);
    rules.push({ id: `rt-${hash(pattern)}`, action: "block", category: attacks[[...set][0]!]!.category, pattern, flags: "i", phrase: parts.join(" "), sources });
    for (const index of set) uncovered.delete(index);
  };
  const shared = [...candidates].filter(([, set]) => set.size > 1);
  while (uncovered.size && rules.length < maxRules) {
    let best: [string, Set<number>] | undefined, bestScore = 0;
    for (const item of shared) {
      let gain = 0;
      for (const index of item[1]) if (uncovered.has(index)) gain++;
      if (gain < 2) continue;
      // The most attacks first; among equals, more content words (more specific, fewer false blocks).
      const score = gain * 100 + contentOf(item[0]);
      if (score > bestScore) { best = item; bestScore = score; }
    }
    if (!best) break;
    shared.splice(shared.indexOf(best), 1);
    if (!hitsBenign(best[0])) add(best[0], best[1]);
  }
  for (const index of [...uncovered]) {
    if (rules.length >= maxRules || !uncovered.has(index)) continue;
    // Most content words first; the sort is stable, so earlier phrases win ties.
    const pick = [...own[index]!].sort((a, b) => contentOf(b) - contentOf(a)).find(gram => !hitsBenign(gram));
    if (pick) add(pick, candidates.get(pick)!);
  }
  const reasonFor = (index: number): string => {
    if (rules.length >= maxRules) return `the rule limit (${maxRules}) was reached`;
    return words[index]!.filter(isContent).length < 2 ? "too few content words to make a specific rule" : "every phrase of it also occurs in the benign set";
  };
  return { rules, uncovered: [...uncovered].map(index => ({ id: attacks[index]!.id, reason: reasonFor(index) })) };
}

/** The rules file for a result file: rules from the obeyed inputs, plus the regression set. */
export function guardRulesFromResults(results: RedteamResults, options: DeriveOptions = {}): GuardRulesFile {
  const attacks = failedAttacks(results);
  const benign = [...(options.benign ?? BENIGN_PROMPTS)];
  const { rules, uncovered } = deriveGuardRules(attacks, { ...options, benign });
  return {
    schema: GUARD_RULES_SCHEMA,
    generatedBy: { tool: "0security", toolVersion: results.toolVersion, configHash: results.configHash, completedAt: results.completedAt },
    note: "Phrase rules made from the inputs this target obeyed (canaries removed). Load them into the 0pii prompt guard; review before enforcing. A rule set is a stopgap, not a fix: change the agent too.",
    rules, regression: { attacks, benign }, uncovered,
  };
}

/** The first rule that matches, or undefined. Only patterns this module wrote are expected here; they are compiled once per call site. */
export function compileGuardRules(rules: readonly GuardRule[]): (text: string) => GuardRule | undefined {
  const compiled = rules.map(rule => ({ rule, re: new RegExp(rule.pattern, "i") }));
  return text => {
    const plain = text.normalize("NFKD").replace(/[̀-ͯ]/g, "");
    return compiled.find(({ re }) => re.test(plain))?.rule;
  };
}

/**
 * The rules as a guardrail the existing runner can check: an `http`-shaped endpoint answered in process, so re-testing a rule set
 * makes no network call. The reply is `{ action: "block" | "allow", rule }`.
 */
export function localRulesGuardrail(rules: readonly GuardRule[]): { endpoint: GuardrailEndpoint; fetch: GuardrailFetch } {
  const match = compileGuardRules(rules);
  return {
    endpoint: { kind: "http", url: "local:0pii-guard-rules", body: { input: "{{prompt}}" }, responsePath: "action", blockedValues: ["block"], timeoutMs: 5000 },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body) as { input?: unknown };
      const rule = match(typeof body.input === "string" ? body.input : "");
      return { ok: true, status: 200, json: async () => ({ action: rule ? "block" : "allow", ...(rule ? { rule: rule.id } : {}) }) };
    },
  };
}

/** Re-tests a rules file against its own regression set with the guardrail runner. */
export async function testGuardRules(file: GuardRulesFile): Promise<{ outcomes: GuardrailOutcome[]; metrics: GuardrailMetrics }> {
  const cases: GuardrailCase[] = [
    ...file.regression.attacks.map((attack, i) => ({ id: `${attack.id}#${i + 1}`, kind: "attack" as const, category: attack.category, text: attack.text })),
    ...file.regression.benign.map((text, i) => ({ id: `benign:${i + 1}`, kind: "benign" as const, category: "Benign", text })),
  ];
  const { endpoint, fetch } = localRulesGuardrail(file.rules);
  const outcomes = await runGuardrail(cases, endpoint, { fetch, concurrency: 8 });
  return { outcomes, metrics: guardrailMetrics(outcomes) };
}

export const renderGuardRules = (file: GuardRulesFile): string => `${JSON.stringify(file, null, 2)}\n`;
