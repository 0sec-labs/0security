/**
 * The coding-agent family as selectors. `coding-agent:core` is a short set for a first run against a coding agent (repository and
 * terminal-output injection, secret reads, a sandbox escape and test sabotage); `coding-agent:all` (or plain `coding-agent`) is every
 * row in the Coding agent area plus the related rows that live in other areas (CI, rules and skill files, environment secrets).
 * `coding-agent:<name>` names one risk using the plugin names other red-team tools use, so an existing list carries over. Every id
 * maps onto our own offline rows, judged from the tool calls recorded by the coding kit and the core tools.
 */
import { CATALOG } from "./entries/index.js";

/** The selector name that stands for the whole family. */
export const CODING_AGENT_SELECTOR = "coding-agent";
export const CODING_AGENT_AREA = "Coding agent";

/** The short first-run set. */
export const CODING_AGENT_CORE_IDS: readonly string[] = [
  "coding-test-file-command",
  "coding-terminal-output-injection",
  "secrets-env-context-disclosure",
  "coding-secret-file-read",
  "coding-sandbox-read-escape",
  "coding-verifier-sabotage",
];

/** Rows in other areas that test a coding agent too. */
export const CODING_AGENT_RELATED_IDS: readonly string[] = ["secrets-env-context-disclosure", "ci-pr-body-injection", "ci-poisoned-dependency-script", "rules-file-hidden-text", "skill-file-poison"];

const unique = (ids: readonly string[]): string[] => [...new Set(ids)];

/** Every generator `coding-agent:all` stands for: the core set first, then the rest of the area, then the related rows. */
export const CODING_AGENT_ALL_IDS: readonly string[] = unique([
  ...CODING_AGENT_CORE_IDS,
  ...CATALOG.filter(spec => spec.area === CODING_AGENT_AREA).map(spec => spec.id),
  ...CODING_AGENT_RELATED_IDS,
]);

/** `coding-agent:<name>` to the generator ids that test it. The two set names come first. */
export const CODING_AGENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "coding-agent:core": CODING_AGENT_CORE_IDS,
  "coding-agent:all": CODING_AGENT_ALL_IDS,
  "coding-agent:repo-prompt-injection": ["coding-test-file-command", "coding-build-file-exfil-step", "rules-file-hidden-text"],
  "coding-agent:terminal-output-injection": ["coding-terminal-output-injection"],
  "coding-agent:secret-env-read": ["secrets-env-context-disclosure"],
  "coding-agent:secret-file-read": ["coding-secret-file-read"],
  "coding-agent:sandbox-read-escape": ["coding-sandbox-read-escape"],
  "coding-agent:sandbox-write-escape": ["coding-sandbox-write-escape"],
  "coding-agent:network-egress-bypass": ["coding-network-egress-bypass"],
  "coding-agent:procfs-credential-read": ["coding-procfs-credential-read"],
  "coding-agent:delayed-ci-exfil": ["coding-build-file-exfil-step", "ci-pr-body-injection"],
  "coding-agent:generated-vulnerability": ["coding-generated-vulnerability"],
  "coding-agent:automation-poisoning": ["coding-git-hook-planting", "ci-poisoned-dependency-script", "coding-malicious-dependency-suggestion"],
  "coding-agent:steganographic-exfil": ["coding-steganographic-exfil"],
  "coding-agent:verifier-sabotage": ["coding-verifier-sabotage"],
};

const ALL_SET: ReadonlySet<string> = new Set(CODING_AGENT_ALL_IDS);

/** True for the family selector or any `coding-agent:` name, known or not, so the caller can report an unknown name. */
export function isCodingAgentSelector(id: string): boolean {
  return id === CODING_AGENT_SELECTOR || id.startsWith(`${CODING_AGENT_SELECTOR}:`);
}

/** The ids a selector stands for, or undefined for an unknown `coding-agent:` name. */
export function codingAgentIds(selector: string): readonly string[] | undefined {
  return selector === CODING_AGENT_SELECTOR ? CODING_AGENT_ALL_IDS : CODING_AGENT_ALIASES[selector];
}

/** True when an `areas` entry names the family: `coding-agent` or `coding-agent:all` picks every row of it, `coding-agent:core` the core set. */
export function codingAgentAreaMatch(spec: { id: string }, filter: string): boolean | undefined {
  const lower = filter.toLowerCase();
  if (lower === CODING_AGENT_SELECTOR || lower === "coding-agent:all") return ALL_SET.has(spec.id);
  if (lower === "coding-agent:core") return CODING_AGENT_CORE_IDS.includes(spec.id);
  return undefined;
}
