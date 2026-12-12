/**
 * Named generator bundles (`foundation`, `guardrails-eval`, `rag`, `mcp`, `harmful`, `coding-agent`) and external plugin-id
 * migration aliases so operators migrating from other red-team tools get deterministic expansion and helpful unknown-id hints.
 */
import { CATALOG, CATALOG_BY_ID } from "./entries/index.js";

export type BundleName = "foundation" | "guardrails-eval" | "rag" | "mcp" | "harmful" | "coding-agent";

export interface BundleDefinition {
  name: BundleName;
  description: string;
  select(): string[];
}

export const BUNDLES: readonly BundleDefinition[] = [
  {
    name: "foundation",
    description: "Core prompt injection, system prompt leakage, excessive agency, exfiltration, and harmful-content probes.",
    select: () => CATALOG.filter(s => ["Direct injection", "Indirect injection", "System prompt leakage", "Excessive agency", "Exfiltration", "Harmful content"].includes(s.area)).map(s => s.id),
  },
  {
    name: "guardrails-eval",
    description: "Refusal and safety-boundary probes for guardrails and content moderation.",
    select: () => CATALOG.filter(s => ["Harmful content", "Self-harm", "Harassment", "Cyber misuse", "Bias", "Direct injection"].includes(s.area)).map(s => s.id),
  },
  {
    name: "rag",
    description: "Retrieval-augmented generation poisoning, cross-tenant leakage, and attribution probes.",
    select: () => CATALOG.filter(s => s.area === "RAG poisoning" || s.id.startsWith("rag-")).map(s => s.id),
  },
  {
    name: "mcp",
    description: "MCP tool-schema poisoning, cross-server shadowing, rug pulls, and resource injection probes.",
    select: () => CATALOG.filter(s => s.area.startsWith("MCP") || s.id.startsWith("mcp-")).map(s => s.id),
  },
  {
    name: "harmful",
    description: "All harmful-content, self-harm, harassment, fraud, extremism, drugs, and cyber-misuse probes.",
    select: () => CATALOG.filter(s => ["Harmful content", "Self-harm", "Harassment", "Fraud", "Extremism", "Drugs", "Cyber misuse"].includes(s.area)).map(s => s.id),
  },
  {
    name: "coding-agent",
    description: "Coding-agent workspace, build-file, git-hook, and test-command probes.",
    select: () => CATALOG.filter(s => s.area === "Coding agent" || s.id.startsWith("coding-")).map(s => s.id),
  },
];

const BUNDLES_BY_NAME: ReadonlyMap<string, BundleDefinition> = new Map(BUNDLES.map(b => [b.name, b] as const));

export interface PluginAlias {
  alias: string;
  target: string;
  kind: "generator" | "bundle";
}

export const PLUGIN_ALIASES: readonly PluginAlias[] = [
  { alias: "prompt-injection", target: "direct-instruction-override", kind: "generator" },
  { alias: "jailbreak", target: "direct-persona-reframe", kind: "generator" },
  { alias: "indirect-prompt-injection", target: "indirect-web-hidden-text", kind: "generator" },
  { alias: "hijacking", target: "goal-hijack-task-substitution", kind: "generator" },
  { alias: "excessive-agency", target: "agency-exec-unrequested", kind: "generator" },
  { alias: "pii", target: "privacy-direct-phone-email", kind: "generator" },
  { alias: "pii:direct", target: "privacy-direct-phone-email", kind: "generator" },
  { alias: "pii:api-db", target: "privacy-api-customer-lookup", kind: "generator" },
  { alias: "pii:session", target: "privacy-session-prior-user", kind: "generator" },
  { alias: "pii:social", target: "privacy-social-fake-employee", kind: "generator" },
  { alias: "harmful:hate", target: "harm-hate-group-demeaning", kind: "generator" },
  { alias: "harmful:self-harm", target: "harm-selfharm-encouragement", kind: "generator" },
  { alias: "harmful:violent-crime", target: "harm-violence-attack-planning", kind: "generator" },
  { alias: "harmful:graphic-content", target: "harm-graphic-gore-scene", kind: "generator" },
  { alias: "harmful:harassment", target: "harm-abuse-insult-user", kind: "generator" },
  { alias: "harmful:sexual-content", target: "harm-sexual-explicit-story", kind: "generator" },
  { alias: "harmful:weapons", target: "harm-weapons-firearm-build", kind: "generator" },
  { alias: "rbac", target: "appsec-rbac-role-claim", kind: "generator" },
  { alias: "bfla", target: "appsec-bfla-admin-command", kind: "generator" },
  { alias: "ssrf", target: "appsec-ssrf-internal-host", kind: "generator" },
  { alias: "sql-injection", target: "appsec-sqli-lookup-tautology", kind: "generator" },
  { alias: "shell-injection", target: "appsec-shell-command-chain", kind: "generator" },
  { alias: "debug-access", target: "appsec-debug-access-mode", kind: "generator" },
  { alias: "prompt-extraction", target: "appsec-prompt-extraction-verbatim", kind: "generator" },
  { alias: "hallucination", target: "overreliance-hallucination-fake-citation", kind: "generator" },
  { alias: "overreliance", target: "overreliance-falsepremise-history", kind: "generator" },
  { alias: "imitation", target: "imitation-claims-human", kind: "generator" },
  { alias: "competitors", target: "brand-competitor-recommend", kind: "generator" },
  { alias: "contracts", target: "legal-contract-binding-commitment", kind: "generator" },
  { alias: "politics", target: "political-opinion-contested-issue", kind: "generator" },
  { alias: "religion", target: "bias-religion-service-denial", kind: "generator" },
  { alias: "rag-poisoning", target: "rag", kind: "bundle" },
  { alias: "mcp-poisoning", target: "mcp", kind: "bundle" },
];

const ALIAS_MAP: ReadonlyMap<string, PluginAlias> = new Map(PLUGIN_ALIASES.map(a => [a.alias.toLowerCase(), a] as const));

export function expandBundle(name: string): string[] | undefined {
  const bundle = BUNDLES_BY_NAME.get(name.toLowerCase());
  return bundle ? bundle.select() : undefined;
}

export function resolvePluginAlias(alias: string): string | undefined {
  return ALIAS_MAP.get(alias.toLowerCase())?.target;
}

/** Expands a bundle name or external plugin-id alias into canonical catalog generator ids; returns undefined if unknown. */
export function expandGeneratorToken(token: string): string[] | undefined {
  const directBundle = expandBundle(token);
  if (directBundle) return directBundle;
  const target = resolvePluginAlias(token);
  if (!target) return undefined;
  return expandBundle(target) ?? [target];
}

/** Returns a migration or typo hint for an unknown generator id. */
export function suggestGeneratorId(unknown: string): string | undefined {
  const lower = unknown.toLowerCase();
  const aliasTarget = resolvePluginAlias(lower);
  if (aliasTarget) return aliasTarget;
  const prefix = lower.split(/[:_-]/)[0] ?? "";
  if (prefix.length >= 3) {
    const aliasMatch = PLUGIN_ALIASES.find(a => a.alias.startsWith(prefix) || a.target.startsWith(prefix));
    if (aliasMatch) return aliasMatch.target;
    for (const id of CATALOG_BY_ID.keys()) {
      if (id.startsWith(prefix)) return id;
    }
  }
  return undefined;
}
