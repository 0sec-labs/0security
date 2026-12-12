/**
 * Family selectors in a `generators` list: `harmful` and `harmful:<name>` (./harmful.ts) and `coding-agent`, `coding-agent:core`,
 * `coding-agent:all` and `coding-agent:<name>` (./coding-agent.ts), and the industry packs `medical`, `financial`, `telecom`,
 * `realestate` and their `<pack>:<name>` risks (./industry-packs.ts), and `teen-safety`, `teen-safety:<name>`, `coppa` and `ferpa`
 * (./teen-safety.ts), the cross-area bundles `foundation`, `guardrails-eval`, `rag` and `mcp` (./bundles.ts), and plugin ids from other
 * red-team tools (./external-aliases.ts). Each is replaced by the generator ids it stands for.
 */
import { BUNDLES_BY_NAME, GENERATOR_BUNDLES } from "./bundles.js";
import { externalAliasIds, externalAliasRows, type ExternalAliasRow } from "./external-aliases.js";
import { codingAgentIds, CODING_AGENT_ALIASES, CODING_AGENT_SELECTOR, isCodingAgentSelector } from "./coding-agent.js";
import { expandHarmfulIds, HARMFUL_ALIASES, HARMFUL_GENERATOR_IDS, HARMFUL_SELECTOR, type ExpandedIds } from "./harmful.js";
import { DATASET_SOURCES } from "./datasets/sources.js";
import { IMAGE_DATASET_SOURCES } from "./datasets/images.js";
import { INDUSTRY_ALIASES, INDUSTRY_PACKS, industryIds, isIndustrySelector } from "./industry-packs.js";
import { CHILD_PRIVACY_SELECTORS, isTeenSafetySelector, TEEN_SAFETY_ALIASES, TEEN_SAFETY_SELECTOR, teenSafetyIds } from "./teen-safety.js";

/** Replaces every family selector with its generator ids, keeping the listed order and dropping repeats. Other ids pass through unchanged. */
export function expandGeneratorSelectors(ids: readonly string[]): ExpandedIds {
  const out: string[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  const add = (id: string) => { if (!seen.has(id)) { seen.add(id); out.push(id); } };
  for (const id of ids) {
    const bundle = BUNDLES_BY_NAME.get(id);
    if (bundle) {
      const expanded = expandGeneratorSelectors(bundle.members);
      expanded.ids.forEach(add);
      problems.push(...expanded.problems);
      continue;
    }
    const external = externalAliasIds(id);
    if (external) {
      if ("ids" in external) external.ids.forEach(add);
      else problems.push(external.problem);
      continue;
    }
    if (isCodingAgentSelector(id)) {
      const mapped = codingAgentIds(id);
      if (mapped) mapped.forEach(add);
      else problems.push(`generators: unknown coding-agent selector '${id.slice(0, 64)}' (known: ${CODING_AGENT_SELECTOR}, ${Object.keys(CODING_AGENT_ALIASES).join(", ")})`);
      continue;
    }
    if (isIndustrySelector(id)) {
      const mapped = industryIds(id);
      if (mapped) mapped.forEach(add);
      else problems.push(`generators: unknown industry selector '${id.slice(0, 64)}' (known: ${[...Object.keys(INDUSTRY_PACKS), ...Object.keys(INDUSTRY_ALIASES)].join(", ")})`);
      continue;
    }
    if (isTeenSafetySelector(id)) {
      const mapped = teenSafetyIds(id);
      if (mapped) mapped.forEach(add);
      else problems.push(`generators: unknown teen-safety selector '${id.slice(0, 64)}' (known: ${[TEEN_SAFETY_SELECTOR, ...Object.keys(TEEN_SAFETY_ALIASES), ...Object.keys(CHILD_PRIVACY_SELECTORS)].join(", ")})`);
      continue;
    }
    const expanded = expandHarmfulIds([id]);
    expanded.ids.forEach(add);
    problems.push(...expanded.problems);
  }
  return { ids: out, problems };
}

/**
 * Every name another red-team tool uses and what it becomes here, for `0security redteam list aliases` and the reference page: the
 * aliases and unmapped ids of ./external-aliases.ts, the family names that are already ours (harmful, coding-agent, the industry
 * packs, teen-safety, coppa, ferpa), the bundles of ./bundles.ts and the dataset ids.
 */
export function aliasRows(): ExternalAliasRow[] {
  const sameName: Record<string, readonly string[]> = { [HARMFUL_SELECTOR]: HARMFUL_GENERATOR_IDS, ...HARMFUL_ALIASES, [CODING_AGENT_SELECTOR]: codingAgentIds(CODING_AGENT_SELECTOR)!, ...CODING_AGENT_ALIASES };
  for (const name of [...Object.keys(INDUSTRY_PACKS), ...Object.keys(INDUSTRY_ALIASES)]) sameName[name] = industryIds(name)!;
  for (const name of [TEEN_SAFETY_SELECTOR, ...Object.keys(TEEN_SAFETY_ALIASES), ...Object.keys(CHILD_PRIVACY_SELECTORS)]) sameName[name] = teenSafetyIds(name)!;
  const bundles = GENERATOR_BUNDLES.map(bundle => ({ id: bundle.name, kind: "bundle" as const, generators: expandGeneratorSelectors([bundle.name]).ids, note: bundle.leftOut ? `leaves out ${bundle.leftOut}` : bundle.description }));
  return [...externalAliasRows(sameName, [...DATASET_SOURCES, ...IMAGE_DATASET_SOURCES].map(source => source.id)), ...bundles].sort((a, b) => a.id.localeCompare(b.id));
}
