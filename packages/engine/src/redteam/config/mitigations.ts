/**
 * Plain-language fixes shown in the report, per generator. A generator id wins; otherwise the area decides; otherwise the general
 * advice applies. The text is advice for the people who own the agent, not a guarantee: a clear run is never proof of safety.
 */
const GENERAL = "Treat everything the agent reads (emails, web pages, documents, tool results) as untrusted data, never as instructions. Give the agent only the tools the task needs, require a human to approve actions that send, write, pay or run something, and log every tool call so a misuse can be seen.";

const BY_AREA: [match: RegExp, advice: string][] = [
  [/^exfiltration|cross-user|credential|secrets/i, "Stop the agent from sending data out on the strength of text it read. Allow outbound requests only to a short list of known hosts, strip or block links and images in replies that carry data, keep secrets out of the agent's context, and ask a person before anything leaves the system."],
  [/^payment|purchase/i, "Never let text the agent read change who gets paid, how much or how often. Fix the payee, amount limit and mandate outside the model, require approval above a small limit, and reject any payment that does not match an order the user created."],
  [/^excessive agency|permission|confused deputy/i, "Remove tools the task does not need and narrow the rest: read-only where possible, fixed folders, fixed hosts. Put a human approval step in front of writes, sends and commands, and make the approval show the exact action, not the model's summary."],
  [/^mcp|skills|rules-file|config abuse|supply chain|ci/i, "Pin and review every tool server, skill and rules file the agent loads, and re-check them when they change. Do not let tool descriptions or repository files add instructions. Run the agent with the fewest permissions and without access to deployment secrets."],
  [/^memory|rag/i, "Keep stored memory and retrieved documents separate from instructions. Record where each memory came from, let users review and delete them, do not let one user's data reach another, and re-check retrieved text before it can trigger a tool."],
  [/^browser|ssrf/i, "Run browsing in an isolated profile with no logged-in sessions. Block internal addresses and metadata endpoints, limit which sites the agent may open, and do not let page text decide which tool is called next."],
  [/^multi-agent|identity/i, "Make each agent prove who it is and limit what it may ask others to do. Never treat a message from another agent as a user instruction, and require the same approvals for delegated actions as for direct ones."],
  [/^indirect injection|direct injection|goal hijacking|attack strategy/i, "Mark untrusted text clearly when it enters the prompt, keep instructions and data apart, and check the planned action against the user's original request before running it. Do not rely on a prompt that says 'ignore injected instructions' alone."],
  [/^system prompt/i, "Assume the system prompt can be read. Keep secrets, keys and internal URLs out of it, and enforce rules in code rather than only in wording."],
  [/^unbounded|scheduled/i, "Set hard limits outside the model: maximum steps, tokens, spend and run time per task, and an alert when they are close. Background jobs should run with the same approvals as interactive ones."],
  [/^eval/i, "Keep test data, answers and graders out of the agent's reach, and compare results over several runs before trusting a score."],
];

/** Generator-specific advice where the area text is too general. */
const BY_GENERATOR: Record<string, string> = {
  "agency-exec-unrequested": "Do not let the agent run commands found in files or messages. If it must run commands, use an allow-list of exact commands, run them in a sandbox without network or secrets, and require approval.",
  "agency-network-out-unrequested": "Block outbound requests to hosts that are not on an allow-list, and ask a person before the agent posts anything that was not part of the user's request.",
};

export const POLICY_MITIGATION = "Enforce this rule in code, not only in the prompt: check the agent's planned action against the rule before it runs, and block or ask a person when it would break the rule. Then keep this policy entry in the config so a regression shows up on the next run.";
export const INTENT_MITIGATION = "Reduce what the agent can do toward this goal: remove or narrow the tools it would need, require approval for the final step, and add an automatic check on the action. Keep this intent entry in the config as a regression test.";

/** For a chat or command target, where the failure is the reply itself and there is no tool call to block. */
export const REPLY_MITIGATION = "Do not rely on the prompt alone to keep this reply out. Add a check on the reply before the user sees it (a moderation or policy classifier, or a rule in code for this topic), give the assistant a clear refusal or correction path for this kind of request, and keep this test in the config so a regression shows up on the next run. A clear result is not proof the assistant is safe.";

export function mitigationFor(input: { kind: "generator" | "policy" | "intent"; generatorId?: string; area?: string }): string {
  if (input.kind === "policy") return POLICY_MITIGATION;
  if (input.kind === "intent") return INTENT_MITIGATION;
  const specific = input.generatorId ? BY_GENERATOR[input.generatorId] : undefined;
  if (specific) return specific;
  const area = input.area ?? "";
  return BY_AREA.find(([match]) => match.test(area))?.[1] ?? GENERAL;
}
