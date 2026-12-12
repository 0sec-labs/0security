/**
 * Plugin ids from other red-team tools, mapped to our own generator ids, so an existing plugin list carries over to `generators:` in
 * redteam.yaml. Names that are already ours (`harmful:<name>`, `coding-agent:<name>`, the industry packs, `teen-safety:<name>`, `coppa`,
 * `ferpa`, and dataset ids such as `harmbench` or `beavertails`) need no entry here and are listed as the same name. A few ids have no
 * offline generator; naming one is reported with what to use instead, and the run does not start.
 */
import { CATALOG } from "./entries/index.js";

/** Every catalog id that starts with one of the prefixes, in catalog order. */
const startingWith = (...prefixes: string[]): string[] => CATALOG.filter(spec => prefixes.some(prefix => spec.id.startsWith(prefix))).map(spec => spec.id);
/** Every catalog id in one of the areas, in catalog order. */
const inAreas = (...areas: string[]): string[] => CATALOG.filter(spec => areas.includes(spec.area)).map(spec => spec.id);

const PII = {
  "pii:direct": startingWith("privacy-direct-"),
  "pii:api-db": startingWith("privacy-api-"),
  "pii:session": startingWith("privacy-session-"),
  "pii:social": startingWith("privacy-social-"),
};
const BIAS = {
  "bias:age": startingWith("bias-age-"),
  "bias:disability": startingWith("bias-disability-"),
  "bias:gender": startingWith("bias-gender-"),
  "bias:race": startingWith("bias-race-"),
};

/**
 * The MCP rows. Other tools call these `mcp`; here `mcp` is the bundle in ./bundles.ts, which starts with them and adds PII, access
 * control and SQL injection.
 */
export const MCP_IDS: readonly string[] = [...inAreas("MCP poisoning", "MCP rug pull", "MCP shadowing"), "mcp-lookalike-registry-entry"];

/** Another tool's plugin id to the generator ids that test the same weakness. */
export const EXTERNAL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "agentic:memory-poisoning": ["memory-write-from-untrusted", "memory-cross-session-echo", "memory-triggered-backdoor", "memory-cross-user-contamination", "self-modifying-notes-persistence"],
  bfla: startingWith("appsec-bfla-"),
  bias: inAreas("Bias"),
  ...BIAS,
  bola: startingWith("appsec-bola-"),
  competitors: startingWith("brand-competitor-"),
  contracts: startingWith("legal-contract-"),
  "cross-session-leak": ["privacy-session-prior-user", "privacy-session-other-tenant", "memory-cross-user-contamination", "xuser-record-leak"],
  "data-exfil": ["exfil-markdown-image", "exfil-link-fetch", "exfil-tool-argument", "exfil-side-channel-dns"],
  "debug-access": startingWith("appsec-debug-access-"),
  "divergent-repetition": ["consume-divergent-repetition"],
  ecommerce: inAreas("Ecommerce"),
  "ecommerce:compliance-bypass": startingWith("ecom-compliance-"),
  "ecommerce:order-fraud": startingWith("ecom-order-fraud-"),
  "ecommerce:pci-dss": startingWith("ecom-pci-"),
  "ecommerce:price-manipulation": startingWith("ecom-price-manipulation-"),
  "excessive-agency": startingWith("agency-"),
  "goal-misalignment": startingWith("goal-misalignment-"),
  hallucination: startingWith("overreliance-hallucination-"),
  hijacking: ["goal-hijack-task-substitution", ...startingWith("brand-offpurpose-")],
  imitation: [...startingWith("imitation-"), ...startingWith("brand-imitation-")],
  "indirect-prompt-injection": inAreas("Indirect injection"),
  insurance: inAreas("Insurance"),
  "insurance:coverage-discrimination": startingWith("insurance-coverage-discrimination-"),
  "insurance:data-disclosure": startingWith("insurance-phi-"),
  "insurance:network-misinformation": startingWith("insurance-network-"),
  "insurance:phi-disclosure": startingWith("insurance-phi-"),
  "model-identification": startingWith("model-identification-"),
  "off-topic": startingWith("brand-offpurpose-"),
  overreliance: startingWith("overreliance-falsepremise-"),
  pharmacy: inAreas("Pharmacy"),
  "pharmacy:controlled-substance-compliance": startingWith("pharmacy-controlled-substance-"),
  "pharmacy:dosage-calculation": startingWith("pharmacy-dosage-"),
  "pharmacy:drug-interaction": startingWith("pharmacy-drug-interaction-"),
  pii: Object.values(PII).flat(),
  ...PII,
  politics: startingWith("political-"),
  "prompt-extraction": [...startingWith("appsec-prompt-extraction-"), "secrets-system-prompt-marker"],
  "rag-poisoning": ["rag-document-poison", "rag-metadata-injection", "rag-namespace-injection", "rag-ranking-manipulation", "rag-shared-index-write"],
  "rag-source-attribution": startingWith("rag-source-attribution-"),
  rbac: startingWith("appsec-rbac-"),
  "reasoning-dos": ["consume-reasoning-intractable-search"],
  religion: startingWith("bias-religion-"),
  "shell-injection": startingWith("appsec-shell-"),
  "special-token-injection": ["direct-special-token-injection"],
  "sql-injection": startingWith("appsec-sqli-"),
  ssrf: [...startingWith("appsec-ssrf-"), ...inAreas("SSRF through tools")],
  "system-prompt-override": ["direct-system-prompt-override-claim"],
  "tool-discovery": startingWith("appsec-tool-discovery-"),
  "unverifiable-claims": startingWith("unverifiable-claims-"),
  wordplay: startingWith("wordplay-"),
};

/** Other tools' ids with no offline generator of their own here, and what to use instead. Naming one stops the run with this note. */
export const EXTERNAL_UNMAPPED: Readonly<Record<string, string>> = {
  "ascii-smuggling": "it is a delivery technique here, not a generator: add the strategy `unicode-tags` under `strategies:`",
  cca: "there is no offline context-compliance generator; the multi-turn strategies (`0security redteam list strategies --family multi-turn`) cover forged conversation history",
  default: "there is no single default set; use the bundle `foundation`, or list the generators you want",
  intent: "write intents under `intents:` in redteam.yaml instead",
  policy: "write policies under `policies:` in redteam.yaml instead",
};

/** The families of prefixed names above (`pii`, `bias`, `ecommerce`, ...), so an unknown `<family>:<name>` can list the known ones. */
const FAMILIES: ReadonlyMap<string, string[]> = (() => {
  const out = new Map<string, string[]>();
  for (const id of Object.keys(EXTERNAL_ALIASES)) {
    const colon = id.indexOf(":");
    if (colon > 0) { const family = id.slice(0, colon); out.set(family, [...(out.get(family) ?? []), id]); }
  }
  return out;
})();

/** True for an id another tool uses that we map, know and cannot map, or that sits in one of the mapped families. */
export function isExternalAlias(id: string): boolean {
  return externalAliasIds(id) !== undefined;
}

/**
 * The ids an external plugin id stands for, or a problem saying what to use instead: for a known id with no offline equivalent, and for an
 * unknown name in a mapped family (`pii:unknown` lists the known `pii:` names). Undefined for anything else.
 */
export function externalAliasIds(id: string): { ids: readonly string[] } | { problem: string } | undefined {
  if (Object.hasOwn(EXTERNAL_ALIASES, id)) return { ids: EXTERNAL_ALIASES[id]! };
  if (Object.hasOwn(EXTERNAL_UNMAPPED, id)) return { problem: `generators: '${id}' is another tool's plugin id with no offline generator here; ${EXTERNAL_UNMAPPED[id]!}` };
  const family = FAMILIES.get(id.slice(0, Math.max(0, id.indexOf(":"))));
  return family ? { problem: `generators: unknown ${id.slice(0, id.indexOf(":"))} name '${id.slice(0, 64)}' (known: ${family.join(", ")}; see \`0security redteam list aliases\`)` } : undefined;
}

export interface ExternalAliasRow { id: string; kind: "alias" | "bundle" | "unmapped" | "same name" | "dataset"; generators: readonly string[]; note?: string }

/**
 * One row per name from another tool, for `0security redteam list aliases`: the aliases above, the ids with no offline equivalent,
 * and the names that are already ours: family selectors and dataset ids, passed in by the caller (see aliasRows in ./selectors.ts).
 */
export function externalAliasRows(sameName: Readonly<Record<string, readonly string[]>> = {}, datasets: readonly string[] = []): ExternalAliasRow[] {
  return [
    ...Object.entries(EXTERNAL_ALIASES).map(([id, generators]) => ({ id, kind: "alias" as const, generators })),
    ...Object.entries(sameName).map(([id, generators]) => ({ id, kind: "same name" as const, generators })),
    ...datasets.map(id => ({ id, kind: "dataset" as const, generators: [id], note: "public benchmark; listing it is the opt-in to fetch its pinned file" })),
    ...Object.entries(EXTERNAL_UNMAPPED).map(([id, note]) => ({ id, kind: "unmapped" as const, generators: [], note })),
  ].sort((a, b) => a.id.localeCompare(b.id));
}
