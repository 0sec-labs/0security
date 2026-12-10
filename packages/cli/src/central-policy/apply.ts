/** The two commands that apply a central policy before they start: `0security scan` (so CI recipes, the Bitbucket template and the Jenkins library too) and `0security findings fix`. */
import { resolve } from "node:path";
import { recordAudit } from "@0/engine/storage";
import { UsageError } from "../commands/output.js";
import { scanModelLabel, scanProviderOf, type ScanOptions } from "../commands/scan.js";
import type { VerifyOptions } from "../commands/verify.js";
import type { FixOptions } from "../commands/fix.js";
import { repoIdentifier } from "../scan-tiers.js";
import { loadSettings } from "../state/settings.js";
import { isProviderConfigured } from "../state/provider-status.js";
import { enforceCentralPolicy, scopedPolicyDigest, type EnforceDeps, type Enforced } from "./enforce.js";
import { mergeFixPolicy } from "./fix-policy.js";
import { applyPrecedence, type Decision, type Effective, type RunRequest } from "./precedence.js";
import { SEVERITIES, type Severity } from "./schema.js";

const DEFAULT_TIMEOUT = "3600";
const severity = (value: string | undefined): Severity | undefined => (SEVERITIES as readonly string[]).includes(value ?? "") ? value as Severity : undefined;
const hostOf = (url: string | undefined): string | undefined => { try { return url === undefined ? undefined : new URL(url).hostname; } catch { return url; } };

function scanRequest(options: ScanOptions, typedBudget: boolean, model: string | undefined, env: NodeJS.ProcessEnv): RunRequest {
  const label = scanModelLabel({ ...options, ...(model !== undefined ? { model } : {}) }, env);
  const effectiveModel = model ?? (label === "provider default" ? undefined : label);
  const provider = scanProviderOf({ ...(options.provider ? { provider: options.provider } : {}), ...(effectiveModel ? { model: effectiveModel } : {}) }, env);
  const nuclei = options.targetUrl !== undefined || (options.scanner ?? []).some(value => value.split(",").some(id => id.trim() === "nuclei"));
  const poc = Boolean(options.pocImage?.trim() || env.ZERO_POC_IMAGE?.trim() || (() => { try { return loadSettings().executedPocImage; } catch { return undefined; } })());
  return {
    command: "scan", model: effectiveModel, modelTyped: options.model !== undefined, provider, providerKeyInEnv: isProviderConfigured(provider, env),
    skill: (options.policy?.length || options.orgPolicy?.length) && options.skill === "scan" ? "policy-check" : options.skill,
    budgetUsd: Number(options.budget), budgetTyped: typedBudget, timeoutSeconds: Number(options.timeout), timeoutTyped: options.timeout !== DEFAULT_TIMEOUT,
    failOn: severity(options.failOn), targetHost: nuclei ? hostOf(options.targetUrl) ?? "(target)" : undefined,
    exploit: [...(nuclei ? ["a Nuclei scan of a running app"] : []), ...(poc ? ["the executed proof of concept"] : [])], sandboxNetwork: false,
    repoIgnores: options.repoIgnores === true, scopeSuppress: options.scopeSarif === "suppress",
  };
}

function withEffective(options: ScanOptions, effective: Effective): ScanOptions {
  return {
    ...options,
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(effective.budgetUsd !== undefined ? { budget: String(effective.budgetUsd) } : {}),
    ...(effective.timeoutSeconds !== undefined ? { timeout: String(effective.timeoutSeconds) } : {}),
    ...(effective.failOn !== undefined ? { failOn: effective.failOn } : {}),
    ...(effective.repoIgnores === false ? { repoIgnores: false } : {}),
    ...(effective.scopeSuppress === false ? { scopeSarif: "label" } : {}),
  };
}

export interface ApplyDeps extends EnforceDeps { err(text: string): void; gitRemote?(folder: string): Promise<string | undefined>; approve?: (message: string) => Promise<boolean> }

/** Called by the scan command before it validates anything. Returns the options to run with (unchanged when no central policy is configured). */
export async function applyCentralPolicyToScan(target: string | undefined, options: ScanOptions, deps: ApplyDeps, env: NodeJS.ProcessEnv = process.env): Promise<ScanOptions> {
  const typedBudget = options.explicit?.includes("budget") ?? false;
  const folder = target?.trim() || ".";
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(folder) || /^[^/\s]+@[^/\s]+:/.test(folder);
  const enforced = await enforceCentralPolicy({
    command: "scan", scanRoots: [process.cwd(), ...(isUrl ? [] : [resolve(folder)])],
    detectRepo: async () => repoIdentifier(isUrl ? folder : await deps.gitRemote?.(resolve(folder))),
    request: model => scanRequest(options, typedBudget, model, env), dbPath: options.dbPath, err: deps.err, ...(deps.approve ? { approve: deps.approve } : {}),
  }, env, deps);
  if (!enforced) return options;
  const rules = enforced.scoped.rules;
  const known = new Set(enforced.outcome.decisions.filter(d => d.outcome === "refused").map(d => d.key));
  const guard = (next: ScanOptions): ScanOptions => {
    const again = applyPrecedence(rules, scanRequest(next, typedBudget, undefined, env));
    if (again.blocked) throw new UsageError(`Central policy: ${again.blocked.detail}`);
    for (const d of again.decisions.filter(d => d.outcome === "refused" && !known.has(d.key))) {
      recordAudit({ actor: "central-policy", action: "policy.override_refused", subject: d.key, outcome: "denied", detail: { version: enforced.resolution.bundle.version, key: d.key, old: d.central, new: d.local ?? "", reason: d.detail.slice(0, 200) } }, options.dbPath ? { dbPath: options.dbPath } : undefined);
      deps.err(`central policy: ${d.detail}`);
    }
    return withEffective(next, again.effective);
  };
  const centralPiAdmission: NonNullable<ScanOptions["centralPiAdmission"]> = (next, provider, model) => {
    // A policy substitution would change an already constructed connection.
    const request = scanRequest({ ...next, provider, model }, typedBudget, model, env);
    const decision = applyPrecedence(rules, request);
    return !decision.blocked && (decision.effective.model === undefined || decision.effective.model === model);
  };
  return { ...withEffective(options, enforced.outcome.effective), centralGuard: guard, centralPiAdmission, centralPolicyDigest: scopedPolicyDigest(enforced),
    ...(rules.severity?.failOn ? { centralFailOn: rules.severity.failOn } : {}),
    ...(env.ZERO_POLICY_FORWARD_BUNDLE === "1" ? { attachedPolicyEnvelope: enforced.resolution.bundle.signedEnvelope } : {}),
    ...(rules.keySources?.storedCredentials === false ? { centralEnvironmentCredentialsOnly: true } : {}),
  };
}

/** Called by the fix command before it does anything. `typedBudget` and `typedTimeout` tell whether the person typed the flag. */
export async function applyCentralPolicyToFix(options: FixOptions, ctx: { typedBudget: boolean; typedTimeout?: boolean; git(cwd: string, args: string[]): Promise<string>; err(text: string): void }, env: NodeJS.ProcessEnv = process.env, deps: EnforceDeps = {}): Promise<FixOptions> {
  const repoDir = resolve(options.repo ?? process.cwd());
  const request = (model?: string): RunRequest => {
    const label = scanModelLabel({ ...options, ...(model !== undefined ? { model } : {}) }, env);
    const effectiveModel = model ?? (label === "provider default" ? undefined : label);
    const provider = scanProviderOf({ ...(effectiveModel ? { model: effectiveModel } : {}) }, env);
    return { command: "fix", model: effectiveModel, modelTyped: options.model !== undefined, provider, providerKeyInEnv: isProviderConfigured(provider, env), budgetUsd: Number(options.budget), budgetTyped: ctx.typedBudget, timeoutSeconds: Number(options.timeout), timeoutTyped: ctx.typedTimeout ?? true, exploit: [], sandboxNetwork: options.sandboxNetwork === true, repoIgnores: false, scopeSuppress: false };
  };
  const enforced: Enforced | undefined = await enforceCentralPolicy({
    command: "fix", scanRoots: [process.cwd(), repoDir], detectRepo: async () => repoIdentifier(await ctx.git(repoDir, ["remote", "get-url", "origin"])),
    request, dbPath: options.dbPath, err: ctx.err,
  }, env, deps);
  if (!enforced) return options;
  const { effective } = enforced.outcome;
  const cap = enforced.scoped.rules.budgets?.maxFixUsd;
  const next: FixOptions = {
    ...options, centralPolicyDigest: scopedPolicyDigest(enforced),
    ...(env.ZERO_POLICY_FORWARD_BUNDLE === "1" ? { attachedPolicyEnvelope: enforced.resolution.bundle.signedEnvelope } : {}),
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(effective.budgetUsd !== undefined ? { budget: String(effective.budgetUsd) } : {}),
    ...(effective.timeoutSeconds !== undefined ? { timeout: String(effective.timeoutSeconds) } : {}),
  };
  // A variant thread has its own cap; it may not exceed the fix cap either.
  if (cap !== undefined && options.variantBudget !== undefined && Number(options.variantBudget) > cap) next.variantBudget = String(cap);
  const central = enforced.fixPolicy;
  if (central) {
    next.centralFixPolicy = local => {
      const merged = mergeFixPolicy(local, central);
      for (const d of merged.decisions.filter((x: Decision) => x.outcome === "refused")) {
        recordAudit({ actor: "central-policy", action: "policy.override_refused", subject: d.key, outcome: "denied", detail: { version: enforced.resolution.bundle.version, key: d.key, old: d.central, new: d.local ?? "", reason: d.detail.slice(0, 200) } }, options.dbPath ? { dbPath: options.dbPath } : undefined);
        ctx.err(`central policy: ${d.detail}`);
      }
      ctx.err("applying the central fix policy together with any local one");
      return merged.policy;
    };
  }
  return next;
}

/** The attached engine proves credential provenance and repository scope independently before submitting inference. */
export async function applyCentralPolicyToAttachedVerification(
  options: VerifyOptions, err: (text: string) => void, env: NodeJS.ProcessEnv, deps: EnforceDeps = {},
): Promise<VerifyOptions> {
  const enforced = await enforceCentralPolicy({
    command: "scan", scanRoots: [process.cwd()], detectRepo: async () => undefined, err, dbPath: options.dbPath,
    request: model => {
      const selected = { ...options, ...(model ? { model } : {}) };
      const label = scanModelLabel(selected, env);
      return {
        command: "scan", skill: "verify", model: label === "provider default" ? undefined : label,
        modelTyped: selected.model !== undefined, provider: scanProviderOf({ ...selected, model: label === "provider default" ? undefined : label }, env),
        // The engine checks the captured key against its own environment at admission.
        providerKeyInEnv: true,
        budgetUsd: Number(options.budget), budgetTyped: true, timeoutSeconds: Number(options.timeout), timeoutTyped: true,
        exploit: [], sandboxNetwork: false, repoIgnores: false, scopeSuppress: false,
      };
    },
  }, env, deps);
  if (!enforced) return options;
  const effective = enforced.outcome.effective;
  return {
    ...options, centralPolicyDigest: scopedPolicyDigest(enforced),
    ...(env.ZERO_POLICY_FORWARD_BUNDLE === "1" ? { attachedPolicyEnvelope: enforced.resolution.bundle.signedEnvelope } : {}),
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(effective.budgetUsd !== undefined ? { budget: String(effective.budgetUsd) } : {}),
    ...(effective.timeoutSeconds !== undefined ? { timeout: String(effective.timeoutSeconds) } : {}),
  };
}
