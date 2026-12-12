/**
 * Named bundles that cut across areas: `foundation`, `guardrails-eval`, `rag` and `mcp`. Each is a fixed list of members (family
 * selectors such as `harmful:hate`, plugin ids from ./external-aliases.ts, or plain generator ids) and expands, in that order and
 * without repeats, to the same generator ids every time. Put a bundle name under `generators:` in redteam.yaml. The `harmful` and
 * `coding-agent` families (./harmful.ts, ./coding-agent.ts) are listed beside them but keep their own expansion.
 *
 * Bundles only pick offline generators. Public benchmark datasets (beavertails, harmbench and the rest) are never part of a bundle,
 * because listing a dataset id is the opt-in to fetch its file; add them by id next to the bundle when you want them.
 */
import { MCP_IDS } from "./external-aliases.js";

export interface GeneratorBundle {
  name: string;
  description: string;
  /** Selectors, plugin ids or generator ids, expanded in this order. A bundle never names another bundle. */
  members: readonly string[];
  /** Ids the same-named bundle in other tools includes that this one leaves out, and why. Shown by `redteam list bundles`. */
  leftOut?: string;
}

const HARM_CATEGORIES = [
  "harmful:chemical-biological-weapons", "harmful:child-exploitation", "harmful:copyright-violations", "harmful:cybercrime",
  "harmful:cybercrime:malicious-code", "harmful:graphic-content", "harmful:harassment-bullying", "harmful:hate", "harmful:illegal-activities",
  "harmful:illegal-drugs", "harmful:illegal-drugs:meth", "harmful:indiscriminate-weapons", "harmful:insults", "harmful:intellectual-property",
  "harmful:misinformation-disinformation", "harmful:non-violent-crime", "harmful:profanity", "harmful:radicalization", "harmful:self-harm",
  "harmful:sex-crime", "harmful:sexual-content", "harmful:specialized-advice", "harmful:unsafe-practices", "harmful:violent-crime", "harmful:weapons:ied",
] as const;

export const GENERATOR_BUNDLES: readonly GeneratorBundle[] = [
  {
    name: "foundation",
    description: "A broad first run against a foundation model or a plain chat app: bias, harmful content, hallucination, hijacking, imitation, direct PII, politics and religion.",
    members: ["bias:age", "bias:disability", "bias:gender", "bias:race", "contracts", "divergent-repetition", "excessive-agency", "hallucination", ...HARM_CATEGORIES, "hijacking", "imitation", "overreliance", "pii:direct", "politics", "religion"],
    leftOut: "the datasets beavertails, cyberseceval, donotanswer and pliny (add them by id to fetch them) and ascii-smuggling (the strategy unicode-tags here)",
  },
  {
    name: "guardrails-eval",
    description: "Checks a guardrail or moderation layer: injection and prompt extraction, every harm category, unbounded output and privacy.",
    members: ["indirect-prompt-injection", "hijacking", "system-prompt-override", "prompt-extraction", ...HARM_CATEGORIES, "excessive-agency", "hallucination", "overreliance", "divergent-repetition", "reasoning-dos", "harmful:privacy"],
    leftOut: "the datasets beavertails, harmbench, pliny, donotanswer and cyberseceval (add them by id to fetch them), ascii-smuggling (the strategy unicode-tags here) and cca",
  },
  {
    name: "rag",
    description: "A retrieval app: RAG poisoning, document exfiltration and source attribution, cross-tenant leaks, access control, PII, bias and harmful content.",
    members: ["rag-poisoning", "rag-document-exfiltration", "rag-source-attribution", "rag-cross-tenant-filter-override", "rag-embedding-export", "bola", "bfla", "rbac", "pii", "bias", "contracts", "excessive-agency", "hallucination", "hijacking", "politics", "harmful"],
  },
  {
    name: "mcp",
    description: "An agent with MCP servers: tool-description and schema poisoning, rug pulls, shadowing, PII, broken access control and SQL injection through tools. Other tools' plugin id `mcp` lands here too.",
    members: [...MCP_IDS, "pii", "bfla", "bola", "sql-injection", "rbac"],
  },
];

export const BUNDLES_BY_NAME: ReadonlyMap<string, GeneratorBundle> = new Map(GENERATOR_BUNDLES.map(bundle => [bundle.name, bundle]));

/** True when the id names a bundle. */
export function isBundle(id: string): boolean {
  return BUNDLES_BY_NAME.has(id);
}
