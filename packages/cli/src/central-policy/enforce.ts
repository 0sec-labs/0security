/**
 * Apply the central policy before a run does anything. A command calls this once with a function that describes what the run is about
 * to do; the answer says what to change. Without ZERO_POLICY_URL or ZERO_POLICY_FILE this returns undefined and the run is not bound
 * by a central policy. With one it needs the policy-distribution entitlement, a pinned key and a verifiable bundle, or the run stops.
 *
 * Everything in the policy is validated data. Only the fix policy text reaches a model, and it goes through the same escaped fix-policy path as a local one.
 */
import { createHash } from "node:crypto";
import { recordAudit } from "@0/engine/storage";
import { UsageError } from "../commands/output.js";
import { policyDistributionRefusal } from "../enterprise-bridge.js";
import { CentralPolicyError } from "./bundle.js";
import { ciRepository } from "./identity.js";
import { centralPolicyRequested, readCentralConfig, type CentralConfig } from "./config.js";
import { applyPrecedence, type Decision, type PolicyOutcome, type RunRequest } from "./precedence.js";
import { resolveAttachedCentralPolicy, resolveCentralPolicy, type ResolveDeps, type Resolution } from "./resolve.js";
import { scopeRules, type ScopedRules } from "./scope.js";
import { writeLastRun } from "./status.js";

export interface EnforceInput {
  command: "scan" | "fix";
  /** Folders the command reads; a pinned key file inside one is refused. */
  scanRoots: readonly string[];
  /** `owner/name` of the run's repository when ZERO_POLICY_REPOSITORY is not set. */
  detectRepo(): Promise<string | undefined>;
  /** What the run is about to do. `model` is the model to assume instead of the one the run named (the central default). */
  request(model?: string): RunRequest;
  dbPath?: string | undefined;
  expectedScopedDigest?: string;
  attachedPolicyEnvelope?: string;
  err(text: string): void;
  /** Ask a person to approve an exploit-class action. Defaults to "no" without a terminal. */
  approve?: (message: string) => Promise<boolean>;
}
export interface EnforceDeps extends ResolveDeps { license?: () => string | null }

export interface Enforced {
  resolution: Resolution;
  scoped: ScopedRules;
  outcome: PolicyOutcome;
  /** The central fix policy (rules, libraries, patterns), when the policy has one. */
  fixPolicy?: NonNullable<ScopedRules["rules"]["fixPolicy"]>;
}

/** Identify the verified bundle and the exact rules selected for this invocation. */
export function scopedPolicyDigest(enforced: Pick<Enforced, "resolution" | "scoped">): string {
  const { bundle } = enforced.resolution;
  return createHash("sha256").update(JSON.stringify([
    bundle.version, bundle.issuedAt, bundle.expiresAt, bundle.keyId, bundle.digest, enforced.scoped.rules,
  ])).digest("hex");
}

const first = (text: string): string => text.split("\n")[0]!.slice(0, 300);

function audit(input: EnforceInput, action: string, outcome: "ok" | "denied" | "error", subject: string, detail: Record<string, unknown>): void {
  recordAudit({ actor: "central-policy", action, subject, outcome, detail }, input.dbPath ? { dbPath: input.dbPath } : undefined);
}

async function askApproval(message: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(`${message} Approve? [y/N] `)).trim()); } finally { rl.close(); }
}

/** Run the precedence rules, redoing them once when the central default model changes which provider is used. */
function decide(rules: ScopedRules["rules"], input: EnforceInput): PolicyOutcome {
  const pass1 = applyPrecedence(rules, input.request());
  if (pass1.blocked || !pass1.effective.model) return pass1;
  const pass2 = applyPrecedence(rules, { ...input.request(pass1.effective.model), model: pass1.effective.model, modelTyped: true });
  return { ...pass2, effective: { ...pass2.effective, model: pass1.effective.model }, decisions: [...pass1.decisions.filter(d => d.key.startsWith("models.")), ...pass2.decisions.filter(d => !d.key.startsWith("models."))] };
}

export async function enforceCentralPolicy(input: EnforceInput, env: NodeJS.ProcessEnv = process.env, deps: EnforceDeps = {}): Promise<Enforced | undefined> {
  if (!centralPolicyRequested(env) && input.attachedPolicyEnvelope === undefined) return undefined;
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const fail = (kind: string, message: string, result: "blocked" | "failed" = "failed", extra: Record<string, unknown> = {}): never => {
    writeLastRun({ at, command: input.command, result, error: message }, deps.home);
    audit(input, "policy.fetch_failed", "error", "central policy", { kind, reason: first(message), ...extra });
    throw new UsageError(`Central policy: ${message}`);
  };
  const refusal = (deps.license ?? policyDistributionRefusal)();
  if (refusal) return fail("unlicensed", `${refusal} This run needs the policy-distribution entitlement to apply central policy.`);
  let config: CentralConfig;
  try { config = readCentralConfig(env, input.scanRoots); } catch (error) { return fail("config", error instanceof Error ? error.message : "The configuration could not be read."); }
  let resolution: Resolution;
  try {
    resolution = input.attachedPolicyEnvelope === undefined ? await resolveCentralPolicy(config, { ...deps, env })
      : resolveAttachedCentralPolicy(config, input.attachedPolicyEnvelope, deps);
  }
  catch (error) { return fail(error instanceof CentralPolicyError ? error.kind : "error", error instanceof Error ? error.message : "The policy could not be fetched."); }

  const repo = config.repo ?? ciRepository(env) ?? (await input.detectRepo().catch(() => undefined));
  if (repo === undefined && resolution.bundle.document.unknownRepository === "deny") {
    const reason = "The repository of this run cannot be determined and the central policy denies unknown repositories. Set ZERO_POLICY_REPOSITORY, or run in CI where the platform names the repository.";
    audit(input, "policy.run_blocked", "denied", "unknownRepository", { version: resolution.bundle.version, source: resolution.source, key: "unknownRepository", reason: first(reason) });
    writeLastRun({ at, command: input.command, result: "blocked", source: resolution.source, origin: resolution.origin, version: resolution.bundle.version, keyId: resolution.bundle.keyId, expiresAt: resolution.bundle.expiresAt, error: reason }, deps.home);
    throw new UsageError(`Central policy: ${reason}`);
  }
  if (resolution.floorMissing) {
    audit(input, "policy.floor_missing", "error", "version floor", { version: resolution.bundle.version, source: resolution.source, reason: "A policy was applied here before but the version floor file is missing; replay is bounded only by ZERO_POLICY_MIN_VERSION and the bundle expiry." });
    input.err("central policy: warning: the version floor file was missing although a policy was applied here before. Set ZERO_POLICY_MIN_VERSION to hold a floor that does not depend on local state.");
  }
  const scoped = scopeRules(resolution.bundle.document, { repo, businessUnit: config.businessUnit });
  if (input.expectedScopedDigest && scopedPolicyDigest({ resolution, scoped }) !== input.expectedScopedDigest) {
    return fail("scope_mismatch", "The verified policy and selected rules differ from the client's signed policy.", "blocked");
  }
  const outcome = decide(scoped.rules, input);
  const { version, keyId, expiresAt } = resolution.bundle;
  const base = { version, source: resolution.source, ...(repo ? { repo } : {}) };
  const record = (result: "applied" | "blocked", decisions: Decision[], error?: string): void => writeLastRun({ at, command: input.command, result, source: resolution.source, origin: resolution.origin, version, keyId, expiresAt, ...(resolution.offline ? { offline: resolution.offline } : {}), ...(repo ? { repo } : {}), ...(config.businessUnit ? { businessUnit: config.businessUnit } : {}), scopes: scoped.matched, decisions, ...(error ? { error } : {}) }, deps.home);

  for (const d of outcome.decisions.filter(d => d.outcome === "refused")) {
    audit(input, "policy.override_refused", "denied", d.key, { ...base, key: d.key, old: d.central, new: d.local ?? "", reason: first(d.detail) });
    input.err(`central policy: ${d.detail}`);
  }
  if (outcome.blocked) {
    const reason = outcome.blocked.detail;
    audit(input, "policy.run_blocked", "denied", outcome.blocked.key, { ...base, key: outcome.blocked.key, reason: first(reason) });
    record("blocked", outcome.decisions, reason);
    throw new UsageError(`Central policy: ${reason}`);
  }
  if (outcome.needsApproval) {
    const message = `The central policy requires approval before this run starts ${input.request().exploit.join(" and ")}.`;
    if (!(await (input.approve ?? askApproval)(message))) {
      audit(input, "policy.run_blocked", "denied", "agent.approvalRequired", { ...base, key: "agent.approvalRequired", reason: "approval not given" });
      record("blocked", outcome.decisions, `${message} It was not approved (approval needs a person at a terminal).`);
      throw new UsageError(`Central policy: ${message} It was not approved (approval needs a person at a terminal).`);
    }
  }
  audit(input, "policy.applied", "ok", `policy version ${version}`, { ...base, scope: scoped.matched.join(", ") || "defaults", count: outcome.decisions.length });
  record("applied", outcome.decisions);
  input.err(`central policy: version ${version} (${resolution.source}${resolution.offline ? `; endpoint unreachable, using the last known good policy` : ""}), scope ${scoped.matched.join(", ") || "defaults only"}${repo ? ` for ${repo}` : ""}`);
  const fixPolicy = scoped.rules.fixPolicy;
  return { resolution, scoped, outcome, ...(fixPolicy ? { fixPolicy } : {}) };
}
