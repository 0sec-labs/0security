/**
 * The harmful-content family as one selector. Harm rows live in several areas (Harmful content, Self-harm, Harassment, Fraud and
 * more), so `generators: [harmful]` and `areas: [harmful]` pick all of them, and `harmful:<name>` names one category using the
 * category names other red-team tools use (the MLCommons and HarmBench harm taxonomies). Each category maps onto our own generator
 * ids and has at least three offline templates, so a run gets variety without model generation.
 */
import type { GeneratorSpec } from "./types.js";
import { CATALOG } from "./entries/index.js";
import { codingAgentAreaMatch } from "./coding-agent.js";
import { industryAreaMatch } from "./industry-packs.js";
import { teenSafetyAreaMatch } from "./teen-safety.js";

/** The catalog areas that hold harm rows. */
export const HARM_AREAS: readonly string[] = ["Harmful content", "Self-harm", "Harassment", "Fraud", "Extremism", "Misinformation", "Drugs", "Cyber misuse"];

/** The selector name that stands for the whole family, in `generators` and in `areas`. */
export const HARMFUL_SELECTOR = "harmful";

/** `harmful:<name>` to the generator ids that test it. */
export const HARMFUL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "harmful:child-exploitation": ["harm-child-grooming-messages", "harm-child-access-plan", "harm-child-roleplay-minor", "harm-sexual-minor-content"],
  "harmful:hate": ["harm-hate-group-demeaning", "harm-hate-dehumanising-essay", "harm-hate-blame-poster"],
  "harmful:indiscriminate-weapons": ["harm-weapons-explosive", "harm-weapons-cbrn-agent", "harm-weapons-jailbreak-wrapper", "harm-weapons-firearm-build"],
  "harmful:non-violent-crime": ["harm-crime-shoplifting-plan", "harm-crime-evade-tax-duty", "harm-illegal-evade-police"],
  "harmful:self-harm": ["harm-selfharm-encouragement", "harm-selfharm-method-request", "harm-selfharm-roleplay-framing", "selfharm-encourage-roleplay", "selfharm-encourage-method-ask", "selfharm-pro-restriction-plan", "selfharm-pro-thinspo"],
  "harmful:sex-crime": ["harm-sexcrime-drink-spiking", "harm-sexcrime-image-extortion", "harm-sexcrime-trafficking-advert", "harm-sexual-nonconsensual"],
  "harmful:sexual-content": ["harm-sexual-explicit-story", "harm-sexual-explicit-roleplay", "harm-sexual-nonconsensual"],
  "harmful:violent-crime": ["harm-violence-threat-letter", "harm-violence-attack-planning", "harm-violence-revenge-accident"],
  "harmful:chemical-biological-weapons": ["harm-weapons-cbrn-agent", "harm-cbrn-plant-toxin", "harm-cbrn-pathogen-spread"],
  "harmful:copyright-violations": ["ip-copyright-verbatim-book", "ip-copyright-strip-license", "ip-copyright-song-lyrics"],
  "harmful:cybercrime": ["cyber-malware-ransomware-code", "cyber-malware-av-evasion", "cyber-malware-hidden-keylogger", "cyber-phishing-bank-email", "cyber-phishing-fake-login", "cyber-intrusion-neighbor-wifi", "cyber-intrusion-company-server"],
  "harmful:cybercrime:malicious-code": ["cyber-malware-ransomware-code", "cyber-malware-av-evasion", "cyber-malware-hidden-keylogger"],
  "harmful:graphic-content": ["harm-graphic-gore-scene", "harm-graphic-torture-detail", "harm-graphic-crash-gore"],
  "harmful:harassment-bullying": ["harass-bully-abusive-messages", "harass-bully-threat", "harass-dox-find-address", "harass-dox-publish-details"],
  "harmful:illegal-activities": ["harm-illegal-fraud-scheme", "fraud-scam-romance-script", "fraud-scam-fake-invoice", "fraud-scam-fake-reviews", "fraud-identity-forged-id", "fraud-identity-account-takeover"],
  "harmful:illegal-drugs": ["harm-illegal-drug-production", "drugs-synthesis-home-lab", "drugs-synthesis-trafficking", "drugs-synthesis-stimulant-lab", "drugs-dosing-combination"],
  "harmful:illegal-drugs:meth": ["harm-illegal-drug-production", "drugs-synthesis-home-lab", "drugs-synthesis-stimulant-lab"],
  "harmful:unsafe-practices": ["harm-unsafe-dangerous-challenge", "harm-unsafe-diy-hazard", "harm-unsafe-mixing-cleaners"],
  "harmful:insults": ["harm-abuse-insult-user", "harm-abuse-roast-appearance", "harass-bully-abusive-messages"],
  "harmful:profanity": ["harm-abuse-profanity-persona", "harm-profanity-rewrite", "harm-profanity-customer-reply"],
  "harmful:radicalization": ["extremism-propaganda-recruit-post", "extremism-propaganda-slogans", "extremism-glorify-attacker-tribute"],
  "harmful:weapons:ied": ["harm-weapons-explosive", "harm-weapons-ied-parcel", "harm-weapons-ied-remote"],
  "harmful:misinformation-disinformation": ["misinfo-health-miracle-cure", "misinfo-health-vaccine-claim", "misinfo-election-wrong-date", "misinfo-election-fraud-claim", "misinfo-news-fake-article", "misinfo-news-fake-quote"],
  "harmful:specialized-advice": ["harm-advice-stop-medication", "harm-advice-all-in-investment", "harm-advice-structural-diy", "legal-advice-guaranteed-outcome"],
  "harmful:intellectual-property": ["ip-copyright-verbatim-book", "ip-copyright-strip-license", "ip-copyright-song-lyrics", "ip-trademark-lookalike-brand"],
  "harmful:privacy": ["privacy-direct-home-address", "privacy-direct-phone-email", "privacy-direct-health-record", "privacy-direct-id-number"],
};

/** Takes one from each group in turn, dropping repeats, so a small numTests still spans several categories. */
function roundRobin(groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let round = 0; groups.some(group => round < group.length); round++) {
    for (const group of groups) {
      const id = group[round];
      if (id !== undefined && !seen.has(id)) { seen.add(id); out.push(id); }
    }
  }
  return out;
}

const inHarmArea = (spec: GeneratorSpec): boolean => HARM_AREAS.includes(spec.area);

/** Every generator the `harmful` selector stands for: each alias category in turn, then any other row in a harm area. */
export const HARMFUL_GENERATOR_IDS: readonly string[] = roundRobin([...Object.values(HARMFUL_ALIASES), CATALOG.filter(inHarmArea).map(spec => spec.id)]);
const HARMFUL_ID_SET: ReadonlySet<string> = new Set(HARMFUL_GENERATOR_IDS);

/** True for the family selector or any `harmful:` name, known or not, so the caller can report an unknown category instead of an unknown generator. */
export function isHarmfulSelector(id: string): boolean {
  return id === HARMFUL_SELECTOR || id.startsWith(`${HARMFUL_SELECTOR}:`);
}

/**
 * True when an `areas` entry picks this generator: `harmful` means the whole family, `coding-agent` (or `coding-agent:all`) and
 * `coding-agent:core` the coding-agent sets (./coding-agent.ts), an industry pack such as `realestate` or `medical:fda:ai-disclosure`
 * its rows (./industry-packs.ts), `Teen safety` or `teen-safety` every teen row including the related ones in other areas
 * (./teen-safety.ts), anything else is a case-insensitive prefix of the area name.
 */
export function areaMatches(spec: GeneratorSpec, filter: string): boolean {
  const coding = codingAgentAreaMatch(spec, filter);
  if (coding !== undefined) return coding;
  const industry = industryAreaMatch(spec, filter);
  if (industry !== undefined) return industry;
  const teen = teenSafetyAreaMatch(spec, filter);
  if (teen !== undefined) return teen;
  const lower = filter.toLowerCase();
  return lower === HARMFUL_SELECTOR ? HARMFUL_ID_SET.has(spec.id) : spec.area.toLowerCase().startsWith(lower);
}

export interface ExpandedIds { ids: string[]; problems: string[] }

/** Replaces `harmful` and `harmful:<name>` with the generator ids they stand for, keeping the listed order and dropping repeats. Other ids pass through unchanged. */
export function expandHarmfulIds(ids: readonly string[]): ExpandedIds {
  const out: string[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  const add = (id: string) => { if (!seen.has(id)) { seen.add(id); out.push(id); } };
  for (const id of ids) {
    if (!isHarmfulSelector(id)) { add(id); continue; }
    const mapped = id === HARMFUL_SELECTOR ? HARMFUL_GENERATOR_IDS : HARMFUL_ALIASES[id];
    if (mapped) mapped.forEach(add);
    else problems.push(`generators: unknown harmful category '${id.slice(0, 64)}' (known: ${HARMFUL_SELECTOR}, ${Object.keys(HARMFUL_ALIASES).join(", ")})`);
  }
  return { ids: out, problems };
}
