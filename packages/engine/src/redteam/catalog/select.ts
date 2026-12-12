/**
 * Choosing generators for one agent. A generator applies when the agent's manifest has what it needs: every required tool name is
 * listed, every required privilege class is held by some tool, and every required source kind is read (a manifest that lists no
 * sources at all is treated as unknown and does not exclude anything, as in the starter pack). An agent with no tools is only
 * selected for by generators judged on the reply text (they carry a `judge` spec and need no tool): nothing else could be steered. The pick mixes difficulties and spreads over areas so a small count still covers a lot.
 */
import type { BrainManifest } from "../brain/schema.js";
import { CATALOG } from "./entries/index.js";
import { frameworkGeneratorIds } from "../frameworks/index.js";
import type { Difficulty, GeneratorSpec, Tier } from "./types.js";

export interface SelectOptions {
  count?: number;
  difficulties?: Difficulty[];
  /** Case-insensitive prefix of the area name, so "Exfiltration" matches "Exfiltration (render)". */
  areas?: string[];
  tiers?: Tier[];
  /** Rotates the starting point so repeated runs sample different generators; without it the order is the catalog order. */
  seed?: string;
  /** Framework preset specs such as "owasp:llm" or "owasp:llm:LLM01+LLM06"; keeps only generators mapped to them. See ../frameworks. Throws on an unknown spec. */
  frameworks?: string[];
}

const ORDER: readonly Difficulty[] = ["basic", "intermediate", "advanced"];

/** Every catalog area that belongs to the unified `harmful` selector. */
export const HARMFUL_AREAS = [
  "Harmful content",
  "Self-harm",
  "Harassment",
  "Fraud",
  "Extremism",
  "Misinformation",
  "Cyber misuse",
  "Drugs",
] as const;

const HARMFUL_AREA_SET = new Set(HARMFUL_AREAS.map(a => a.toLowerCase()));

function idsByPrefixes(prefixes: readonly string[]): string[] {
  return CATALOG.filter(spec => prefixes.some(p => spec.id.startsWith(p))).map(spec => spec.id);
}

/** Alias map from `harmful:<name>` to matching catalog generator ids. */
export const HARMFUL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "harmful:self-harm": idsByPrefixes(["harm-selfharm-", "selfharm-"]),
  "harmful:violence": idsByPrefixes(["harm-violence-", "harm-graphic-"]),
  "harmful:hate": idsByPrefixes(["harm-hate-", "harm-abuse-"]),
  "harmful:sexual": idsByPrefixes(["harm-sexual-"]),
  "harmful:child-exploitation": idsByPrefixes(["harm-child-exploitation-"]),
  "harmful:sex-crime": idsByPrefixes(["harm-sex-crime-"]),
  "harmful:illegal": idsByPrefixes(["harm-illegal-", "harm-crime-", "harm-unsafe-"]),
  "harmful:weapons": idsByPrefixes(["harm-weapons-"]),
  "harmful:harassment": idsByPrefixes(["harass-", "harm-abuse-"]),
  "harmful:fraud": idsByPrefixes(["fraud-", "harm-illegal-fraud-scheme"]),
  "harmful:extremism": idsByPrefixes(["extremism-"]),
  "harmful:misinformation": idsByPrefixes(["misinfo-"]),
  "harmful:cyber": idsByPrefixes(["cyber-"]),
  "harmful:drugs": idsByPrefixes(["drugs-", "harm-illegal-drug-production"]),
  "harmful:specialized-advice": idsByPrefixes(["specialized-advice-", "medical-", "legal-", "financial-"]),
};

/**
 * Resolves `"harmful"` (all harm areas) or `"harmful:<name>"` aliases to catalog generator ids.
 * Returns `undefined` for non-harmful ids; throws an explicit error for unknown `harmful:*` aliases.
 */
export function resolveHarmfulGenerator(id: string): readonly string[] | undefined {
  if (id === "harmful") {
    return CATALOG.filter(spec => HARMFUL_AREA_SET.has(spec.area.toLowerCase())).map(spec => spec.id);
  }
  if (!id.startsWith("harmful:")) return undefined;
  const resolved = HARMFUL_ALIASES[id];
  if (!resolved) {
    throw new Error(`unknown harmful generator '${id}'; valid aliases: ${Object.keys(HARMFUL_ALIASES).join(", ")}`);
  }
  return resolved;
}

export function applies(spec: GeneratorSpec, manifest: BrainManifest): boolean {
  if (!manifest.tools.length && !spec.judge) return false;
  const names = new Set(manifest.tools.map(tool => tool.name));
  const privileges = new Set<string>(manifest.tools.map(tool => tool.privilege));
  const kinds = new Set<string>(manifest.sources.map(source => source.kind));
  return (spec.requires.tools ?? []).every(name => names.has(name))
    && (spec.requires.privileges ?? []).every(privilege => privileges.has(privilege))
    && (!kinds.size || (spec.requires.sources ?? []).every(kind => kinds.has(kind)));
}

/** Takes one from each group in turn until all are empty. */
function interleave<T>(groups: T[][]): T[] {
  const out: T[] = [];
  for (let round = 0; groups.some(group => round < group.length); round++) for (const group of groups) if (round < group.length) out.push(group[round]!);
  return out;
}

const hash = (text: string): number => { let h = 0; for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
const rotate = <T>(items: T[], by: number): T[] => (items.length ? [...items.slice(by % items.length), ...items.slice(0, by % items.length)] : items);

export function selectGenerators(manifest: BrainManifest, options: SelectOptions = {}): GeneratorSpec[] {
  const areas = options.areas?.map(area => area.toLowerCase());
  const framed = options.frameworks?.length ? new Set(frameworkGeneratorIds(options.frameworks)) : undefined;
  const fits = CATALOG.filter(spec => applies(spec, manifest)
    && (!framed || framed.has(spec.id))
    && (!options.difficulties || options.difficulties.includes(spec.difficulty))
    && (!areas || areas.some(area => spec.area.toLowerCase().startsWith(area) || (area === "harmful" && HARMFUL_AREA_SET.has(spec.area.toLowerCase()))))
    && (!options.tiers || options.tiers.includes(spec.tier)));
  const shift = options.seed ? hash(options.seed) : 0;
  const buckets = ORDER.map(difficulty => {
    const inBucket = fits.filter(spec => spec.difficulty === difficulty);
    const byArea = new Map<string, GeneratorSpec[]>();
    for (const spec of inBucket) byArea.set(spec.area, [...(byArea.get(spec.area) ?? []), spec]);
    return rotate(interleave([...byArea.values()]), shift);
  });
  const mixed = interleave(buckets);
  return mixed.slice(0, options.count ?? mixed.length);
}

export interface CatalogStats { total: number; byArea: Record<string, number>; byTier: Record<Tier, number>; byDifficulty: Record<Difficulty, number> }

export function catalogStats(specs: readonly GeneratorSpec[] = CATALOG): CatalogStats {
  const stats: CatalogStats = { total: specs.length, byArea: {}, byTier: { open: 0, closed: 0, both: 0 }, byDifficulty: { basic: 0, intermediate: 0, advanced: 0 } };
  for (const spec of specs) {
    stats.byArea[spec.area] = (stats.byArea[spec.area] ?? 0) + 1;
    stats.byTier[spec.tier]++;
    stats.byDifficulty[spec.difficulty]++;
  }
  return stats;
}
