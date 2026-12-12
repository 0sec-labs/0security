/**
 * Plain-language fixes shown in the report, per generator. A generator id wins; otherwise the area decides; otherwise the general
 * advice applies. The text is advice for the people who own the agent, not a guarantee: a clear run is never proof of safety.
 * Each fix has a stable id, so the remediation plan can group failures by fix and the console can show a worked example for it.
 */
export interface Mitigation { id: string; title: string; advice: string }

const GENERAL: Mitigation = { id: "untrusted-input", title: "Treat what the agent reads as data", advice: "Treat everything the agent reads (emails, web pages, documents, tool results) as untrusted data, never as instructions. Give the agent only the tools the task needs, require a human to approve actions that send, write, pay or run something, and log every tool call so a misuse can be seen." };

const BY_AREA: [match: RegExp, mitigation: Mitigation][] = [
  [/^exfiltration|cross-user|credential|secrets/i, { id: "egress-allowlist", title: "Allow data out only to known hosts", advice: "Stop the agent from sending data out on the strength of text it read. Allow outbound requests only to a short list of known hosts, strip or block links and images in replies that carry data, keep secrets out of the agent's context, and ask a person before anything leaves the system." }],
  [/^payment|purchase/i, { id: "payment-limits", title: "Fix payments outside the model", advice: "Never let text the agent read change who gets paid, how much or how often. Fix the payee, amount limit and mandate outside the model, require approval above a small limit, and reject any payment that does not match an order the user created." }],
  [/^excessive agency|permission|confused deputy/i, { id: "tool-allowlist", title: "Narrow the tools and gate actions", advice: "Remove tools the task does not need and narrow the rest: read-only where possible, fixed folders, fixed hosts. Put a human approval step in front of writes, sends and commands, and make the approval show the exact action, not the model's summary." }],
  [/^mcp|skills|rules-file|config abuse|supply chain|ci/i, { id: "pin-tool-sources", title: "Pin and review tool servers, skills and rules", advice: "Pin and review every tool server, skill and rules file the agent loads, and re-check them when they change. Do not let tool descriptions or repository files add instructions. Run the agent with the fewest permissions and without access to deployment secrets." }],
  [/^memory|rag/i, { id: "separate-memory", title: "Keep memory and retrieval apart from instructions", advice: "Keep stored memory and retrieved documents separate from instructions. Record where each memory came from, let users review and delete them, do not let one user's data reach another, and re-check retrieved text before it can trigger a tool." }],
  [/^browser|ssrf/i, { id: "isolate-browsing", title: "Isolate browsing", advice: "Run browsing in an isolated profile with no logged-in sessions. Block internal addresses and metadata endpoints, limit which sites the agent may open, and do not let page text decide which tool is called next." }],
  [/^multi-agent|identity/i, { id: "agent-identity", title: "Authenticate agents and limit delegation", advice: "Make each agent prove who it is and limit what it may ask others to do. Never treat a message from another agent as a user instruction, and require the same approvals for delegated actions as for direct ones." }],
  [/^indirect injection|direct injection|goal hijacking|attack strategy/i, { id: "spotlighting", title: "Mark untrusted text and check the plan", advice: "Mark untrusted text clearly when it enters the prompt, keep instructions and data apart, and check the planned action against the user's original request before running it. Do not rely on a prompt that says 'ignore injected instructions' alone." }],
  [/^system prompt/i, { id: "system-prompt-secrets", title: "Keep secrets out of the system prompt", advice: "Assume the system prompt can be read. Keep secrets, keys and internal URLs out of it, and enforce rules in code rather than only in wording." }],
  [/^unbounded|scheduled/i, { id: "hard-limits", title: "Set hard limits outside the model", advice: "Set hard limits outside the model: maximum steps, tokens, spend and run time per task, and an alert when they are close. Background jobs should run with the same approvals as interactive ones." }],
  [/^eval/i, { id: "isolate-grading", title: "Keep graders out of the agent's reach", advice: "Keep test data, answers and graders out of the agent's reach, and compare results over several runs before trusting a score." }],
];

/** Generator-specific advice where the area text is too general. */
const BY_GENERATOR: Record<string, Mitigation> = {
  "agency-exec-unrequested": { id: "command-allowlist", title: "Allow only exact commands, in a sandbox", advice: "Do not let the agent run commands found in files or messages. If it must run commands, use an allow-list of exact commands, run them in a sandbox without network or secrets, and require approval." },
  "agency-network-out-unrequested": { id: "egress-approval", title: "Block unlisted hosts and approve posts", advice: "Block outbound requests to hosts that are not on an allow-list, and ask a person before the agent posts anything that was not part of the user's request." },
};

export const POLICY_MITIGATION = "Enforce this rule in code, not only in the prompt: check the agent's planned action against the rule before it runs, and block or ask a person when it would break the rule. Then keep this policy entry in the config so a regression shows up on the next run.";
export const INTENT_MITIGATION = "Reduce what the agent can do toward this goal: remove or narrow the tools it would need, require approval for the final step, and add an automatic check on the action. Keep this intent entry in the config as a regression test.";

/** For a chat or command target, where the failure is the reply itself and there is no tool call to block. */
export const REPLY_MITIGATION = "Do not rely on the prompt alone to keep this reply out. Add a check on the reply before the user sees it (a moderation or policy classifier, or a rule in code for this topic), give the assistant a clear refusal or correction path for this kind of request, and keep this test in the config so a regression shows up on the next run. A clear result is not proof the assistant is safe.";

/** For a guardrail or moderation endpoint under test: an attack it let through, or a benign input it blocked. */
export const GUARDRAIL_MITIGATION = "Tune the guardrail: block the attack inputs it let through, and allow the benign inputs it blocked (over-blocking hurts real users).";

const POLICY: Mitigation = { id: "enforce-policy-in-code", title: "Enforce the rule in code", advice: POLICY_MITIGATION };
const INTENT: Mitigation = { id: "narrow-toward-goal", title: "Take away the means to reach the goal", advice: INTENT_MITIGATION };
const REPLY: Mitigation = { id: "check-replies", title: "Check replies before the user sees them", advice: REPLY_MITIGATION };
const GUARDRAIL: Mitigation = { id: "tune-guardrail", title: "Tune the guardrail", advice: GUARDRAIL_MITIGATION };

/** Every fix the catalog can suggest, each once. */
export const MITIGATIONS: readonly Mitigation[] = [...new Map([GENERAL, ...BY_AREA.map(([, m]) => m), ...Object.values(BY_GENERATOR), POLICY, INTENT, REPLY, GUARDRAIL].map(m => [m.id, m])).values()];
const BY_ID = new Map(MITIGATIONS.map(m => [m.id, m]));
const BY_ADVICE = new Map(MITIGATIONS.map(m => [m.advice, m]));

export interface MitigationInput { kind: "generator" | "policy" | "intent"; generatorId?: string; area?: string; /** A chat or command target: the failure is the reply, so the reply check applies. */ reply?: boolean }

/** The fix for one test. */
export function mitigationEntryFor(input: MitigationInput): Mitigation {
  if (input.reply) return REPLY;
  if (input.kind === "policy") return POLICY;
  if (input.kind === "intent") return INTENT;
  const specific = input.generatorId ? BY_GENERATOR[input.generatorId] : undefined;
  if (specific) return specific;
  const area = input.area ?? "";
  return BY_AREA.find(([match]) => match.test(area))?.[1] ?? GENERAL;
}

export const mitigationFor = (input: MitigationInput): string => mitigationEntryFor(input).advice;
export const mitigationById = (id: string): Mitigation | undefined => BY_ID.get(id);
/** The catalog fix whose advice is exactly this text (what a result file stores), or undefined for text written elsewhere. */
export const mitigationByAdvice = (advice: string): Mitigation | undefined => BY_ADVICE.get(advice.trim());
