/**
 * Precedence between a central policy and what the run asked for locally.
 * Restricted keys (everything the policy sets) can be tightened locally and never loosened:
 *   applied   the central value is used (the run asked for nothing, or the same)
 *   tightened the run asked for something stricter; that is kept
 *   refused   the run asked for something looser; the central value is used instead (an audit event is written)
 *   blocked   the run cannot continue (a kill switch, a model or skill that is not allowed, an action the policy forbids)
 * Keys the policy does not set are not restricted and are never mentioned.
 */
import { globToRegExp } from "../scan-tiers.js";
import { SEVERITIES, type PolicyRules, type Severity } from "./schema.js";

export type DecisionOutcome = "applied" | "tightened" | "refused" | "blocked";
export interface Decision { key: string; outcome: DecisionOutcome; central: string; local?: string; detail: string }

/** What a run is about to do, read from its options before anything starts. */
export interface RunRequest {
  command: "scan" | "fix";
  /** The model the run would use after defaults, as shown to the operator; undefined when the engine picks one. */
  model?: string | undefined;
  modelTyped: boolean;
  provider: string;
  /** The provider's key is in this process's environment (not only saved on the machine). */
  providerKeyInEnv: boolean;
  skill?: string | undefined;
  budgetUsd: number;
  budgetTyped: boolean;
  timeoutSeconds: number;
  timeoutTyped: boolean;
  failOn?: Severity | undefined;
  /** Hosts a network-scanning target names (`--target-url`); undefined when the run scans none. */
  targetHost?: string | undefined;
  /** Actions that exercise a finding or send traffic: the executed PoC, a Nuclei scan of a running app. */
  exploit: string[];
  sandboxNetwork: boolean;
  repoIgnores: boolean;
  scopeSuppress: boolean;
}

/** The request after the policy: only the keys the policy can change are present. */
export interface Effective { model?: string; budgetUsd?: number; timeoutSeconds?: number; failOn?: Severity; repoIgnores?: false; scopeSuppress?: false }
export interface PolicyOutcome { effective: Effective; decisions: Decision[]; blocked?: Decision; needsApproval: boolean }

const matchAny = (patterns: readonly string[], value: string): boolean => patterns.some(p => globToRegExp(p.toLowerCase(), true).test(value.toLowerCase()));
const rank = (s: Severity): number => SEVERITIES.indexOf(s);

export function applyPrecedence(rules: PolicyRules, request: RunRequest): PolicyOutcome {
  const decisions: Decision[] = [];
  const effective: Effective = {};
  const add = (d: Decision): void => { decisions.push(d); };
  const blocked = (d: Omit<Decision, "outcome">): PolicyOutcome => { const decision: Decision = { ...d, outcome: "blocked" }; add(decision); return { effective, decisions, blocked: decision, needsApproval: false }; };
  const agent = rules.agent ?? {};

  if (agent.killSwitch) return blocked({ key: "agent.killSwitch", central: "engaged", detail: agent.killSwitchMessage ?? "The central policy has stopped all runs (kill switch)." });

  // Models.
  const models = rules.models;
  if (models?.allowed || models?.default) {
    const fallback = models.default;
    let model = request.model;
    if (!request.modelTyped && fallback) { model = fallback; effective.model = fallback; add({ key: "models.default", outcome: "applied", central: fallback, detail: `The run named no model; the central default ${fallback} is used.` }); }
    if (models.allowed) {
      const list = models.allowed.join(", ");
      if (model === undefined || !matchAny(models.allowed, model)) {
        if (request.modelTyped && fallback && matchAny(models.allowed, fallback)) { effective.model = fallback; add({ key: "models.allowed", outcome: "refused", central: list, local: model ?? "(none)", detail: `Model ${model} is not allowed; the central default ${fallback} is used.` }); }
        else return blocked({ key: "models.allowed", central: list, local: model ?? "provider default", detail: model === undefined ? `The run does not name a model and the policy allows only: ${list}. Pass --model with one of them.` : `Model ${model} is not allowed by the central policy (allowed: ${list}). Pass --model with an allowed model.` });
      } else add({ key: "models.allowed", outcome: "applied", central: list, local: model, detail: `Model ${model} is allowed.` });
    }
  }

  // Credentials.
  const sources = rules.keySources;
  if (sources?.providers && !sources.providers.includes(request.provider)) return blocked({ key: "keySources.providers", central: sources.providers.join(", "), local: request.provider, detail: `Provider ${request.provider} is not allowed by the central policy (allowed: ${sources.providers.join(", ")}).` });
  if (sources?.storedCredentials === false && !request.providerKeyInEnv) return blocked({ key: "keySources.storedCredentials", central: "environment only", local: request.provider, detail: `The central policy accepts provider keys from the environment only; no ${request.provider} key is set in the environment.` });
  if (sources?.providers || sources?.storedCredentials !== undefined) add({ key: "keySources", outcome: "applied", central: [sources.providers?.join(", "), sources.storedCredentials === false ? "environment only" : undefined].filter(Boolean).join("; "), local: request.provider, detail: "The provider and its key source are allowed." });

  // Skills.
  if (rules.skills?.allowed && request.skill !== undefined) {
    const list = rules.skills.allowed.join(", ");
    if (!matchAny(rules.skills.allowed, request.skill)) return blocked({ key: "skills.allowed", central: list, local: request.skill, detail: `Skill ${request.skill} is not allowed by the central policy (allowed: ${list}).` });
    add({ key: "skills.allowed", outcome: "applied", central: list, local: request.skill, detail: `Skill ${request.skill} is allowed.` });
  }

  // Budgets and time.
  const b = rules.budgets ?? {};
  const cap = request.command === "fix" ? b.maxFixUsd : b.maxScanUsd;
  const capKey = request.command === "fix" ? "budgets.maxFixUsd" : "budgets.maxScanUsd";
  let budget = request.budgetUsd;
  if (request.command === "scan" && b.defaultScanUsd !== undefined && !request.budgetTyped) { budget = b.defaultScanUsd; effective.budgetUsd = budget; add({ key: "budgets.defaultScanUsd", outcome: "applied", central: `$${b.defaultScanUsd}`, detail: `The run set no budget; the central default $${b.defaultScanUsd} is used.` }); }
  if (cap !== undefined) {
    if (budget > cap) { effective.budgetUsd = cap; add({ key: capKey, outcome: request.budgetTyped ? "refused" : "applied", central: `$${cap}`, local: `$${budget}`, detail: `The budget is capped at $${cap}.` }); }
    else add({ key: capKey, outcome: budget < cap && request.budgetTyped ? "tightened" : "applied", central: `$${cap}`, local: `$${budget}`, detail: `The budget stays within the $${cap} cap.` });
  }
  if (b.maxTimeoutSeconds !== undefined) {
    const max = b.maxTimeoutSeconds;
    if (request.timeoutSeconds > max) { effective.timeoutSeconds = max; add({ key: "budgets.maxTimeoutSeconds", outcome: request.timeoutTyped ? "refused" : "applied", central: `${max}s`, local: `${request.timeoutSeconds}s`, detail: `The time limit is capped at ${max} seconds.` }); }
    else add({ key: "budgets.maxTimeoutSeconds", outcome: request.timeoutSeconds < max && request.timeoutTyped ? "tightened" : "applied", central: `${max}s`, local: `${request.timeoutSeconds}s`, detail: `The time limit stays within ${max} seconds.` });
  }

  // Agent limits.
  let needsApproval = false;
  if (request.exploit.length) {
    if (agent.exploitationAllowed === false) return blocked({ key: "agent.exploitationAllowed", central: "false", local: request.exploit.join(", "), detail: `The central policy does not allow ${request.exploit.join(" or ")}. Remove it from the command line, the environment and the settings.` });
    if (agent.exploitationAllowed === true) add({ key: "agent.exploitationAllowed", outcome: "applied", central: "true", local: request.exploit.join(", "), detail: "Exploitation is allowed." });
    if (agent.approvalRequired) { needsApproval = true; add({ key: "agent.approvalRequired", outcome: "applied", central: "true", local: request.exploit.join(", "), detail: "A person must approve before this starts." }); }
  }
  const network = agent.network;
  if (network === "none" && (request.targetHost !== undefined || request.sandboxNetwork)) return blocked({ key: "agent.network", central: "none", local: request.targetHost ?? "sandbox network", detail: "The central policy allows no network access for runs; drop --target-url and --sandbox-network." });
  if (network === "allowlist") {
    const hosts = agent.networkHosts ?? [];
    if (request.sandboxNetwork) return blocked({ key: "agent.network", central: `allowlist: ${hosts.join(", ") || "(empty)"}`, local: "sandbox network", detail: "The central policy allows only listed hosts, and a sandbox with network access cannot be limited to them; drop --sandbox-network." });
    if (request.targetHost !== undefined) {
      if (!matchAny(hosts, request.targetHost)) return blocked({ key: "agent.network", central: `allowlist: ${hosts.join(", ") || "(empty)"}`, local: request.targetHost, detail: `Host ${request.targetHost} is not on the central policy's list.` });
      add({ key: "agent.network", outcome: "applied", central: `allowlist: ${hosts.join(", ")}`, local: request.targetHost, detail: `Host ${request.targetHost} is on the list.` });
    }
  }

  // Severity and suppression.
  const failOn = rules.severity?.failOn;
  if (failOn) {
    if (!request.failOn) { effective.failOn = failOn; add({ key: "severity.failOn", outcome: "applied", central: failOn, detail: `The run sets no --fail-on; the central level ${failOn} is used.` }); }
    else if (rank(request.failOn) < rank(failOn)) { effective.failOn = failOn; add({ key: "severity.failOn", outcome: "refused", central: failOn, local: request.failOn, detail: `--fail-on ${request.failOn} is looser than the central ${failOn}; ${failOn} is used.` }); }
    else add({ key: "severity.failOn", outcome: rank(request.failOn) > rank(failOn) ? "tightened" : "applied", central: failOn, local: request.failOn, detail: `--fail-on ${request.failOn} is at least as strict as ${failOn}.` });
  }
  const s = rules.suppression;
  if (s?.allowRepoIgnores === false) {
    if (request.repoIgnores) { effective.repoIgnores = false; add({ key: "suppression.allowRepoIgnores", outcome: "refused", central: "false", local: "true", detail: "Scanner ignore files from the repository are not allowed; --repo-ignores was dropped." }); }
    else add({ key: "suppression.allowRepoIgnores", outcome: "applied", central: "false", detail: "Scanner ignore files from the repository stay off." });
  }
  if (s?.allowScopeSuppress === false) {
    if (request.scopeSuppress) { effective.scopeSuppress = false; add({ key: "suppression.allowScopeSuppress", outcome: "refused", central: "false", local: "suppress", detail: "Marking out-of-scope results suppressed is not allowed; --scope-sarif label is used." }); }
    else add({ key: "suppression.allowScopeSuppress", outcome: "applied", central: "false", detail: "Out-of-scope results are labelled, not suppressed." });
  }
  return { effective, decisions, needsApproval };
}
