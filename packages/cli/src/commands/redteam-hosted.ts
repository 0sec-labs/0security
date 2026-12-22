/**
 * Hosted generation for the red-team commands: whether 0security Cloud is used (on by default when no own generation model is
 * configured, see decideHosted in the engine), which bearer it gets (ZERO_CLOUD_TOKEN, else a license, else the free account from
 * `0security login`) and what is printed: a one-time notice when it is used by default, one warning line whenever it was asked and could
 * not supply scenarios (also when it was asked for explicitly), and a one-time note when only the old ZERO_BRAIN_* names are set. A failure never stops a run; the open catalog runs instead.
 */
import { CLOUD_TOKEN_ENV, CLOUD_URL_ENV, cloudTokenFrom, decideHosted, deprecatedCloudEnv, hostedDefaultNotice, hostedFallbackWarning, type BrainResult, type HostedGenerator, type HostedDecision, type RemoteSetting } from "@0/engine";
import { brainLicenseToken } from "../enterprise-bridge.js";
import { loadCloudAccount, recordCloudUsage } from "../state/cloud-account.js";

export interface HostedOptions { setting?: RemoteSetting; offline?: boolean; url?: string; localModel?: boolean }
export interface HostedPlan { decision: HostedDecision; /** The environment for the call: URL and bearer filled in when 0security Cloud is used. */ env: NodeJS.ProcessEnv; signedIn: boolean; /** The free-account token is the bearer, so reported usage is this account's. */ usesAccount: boolean }

let noticeShown = false;
let deprecationShown = false;
/** Tests only: lets the next default use print the notice (and the deprecation note) again. */
export function resetHostedNotice(): void { noticeShown = false; deprecationShown = false; }

const homeOf = (env: NodeJS.ProcessEnv): string | undefined => env["HOME"]?.trim() || undefined;

/** Decides and builds the environment. The account token is used only when neither ZERO_CLOUD_TOKEN (or the old name) nor a license supplies one. */
export function planHosted(env: NodeJS.ProcessEnv, options: HostedOptions): HostedPlan {
  const account = loadCloudAccount(homeOf(env));
  const decision = decideHosted({ env, ...options, signedIn: Boolean(account) });
  if (!decision.use) return { decision, env, signedIn: Boolean(account), usesAccount: false };
  let out: NodeJS.ProcessEnv = { ...env, [CLOUD_URL_ENV]: decision.url };
  const explicit = cloudTokenFrom(env);
  if (explicit) out = { ...out, [CLOUD_TOKEN_ENV]: explicit };
  else { const license = brainLicenseToken(env); if (license) out = { ...out, [CLOUD_TOKEN_ENV]: license }; }
  const usesAccount = !out[CLOUD_TOKEN_ENV]?.trim() && Boolean(account);
  if (usesAccount && account) out = { ...out, [CLOUD_TOKEN_ENV]: account.token };
  return { decision, env: out, signedIn: Boolean(account), usesAccount };
}

/** One line per process when only the old ZERO_BRAIN_* names are set: they still work, the new names win when both are set. */
export function deprecatedEnvOnce(env: NodeJS.ProcessEnv, err: (text: string) => void): void {
  if (deprecationShown) return;
  const pairs = deprecatedCloudEnv(env);
  if (pairs.length === 0) return;
  deprecationShown = true;
  err(`note: ${pairs.map(([old, next]) => `${old} is now ${next}`).join(", ")}; the old ${pairs.length === 1 ? "name still works" : "names still work"} for now.`);
}

/** The one-time notice, printed before the first default use in this process (plus the deprecation note, when `env` is given). */
export function noticeOnce(decision: HostedDecision, err: (text: string) => void, env?: NodeJS.ProcessEnv): void {
  if (env && decision.use) deprecatedEnvOnce(env, err);
  if (!decision.use || !decision.byDefault || noticeShown) return;
  noticeShown = true;
  err(hostedDefaultNotice(decision.url));
}

/** After a hosted call: records the usage the service reported and returns the warning line (without the `warning: ` prefix) to print, if any. */
export function afterHostedCall(result: BrainResult, plan: HostedPlan, now: Date = new Date()): string | undefined {
  if (result.usage && plan.usesAccount) recordCloudUsage(result.usage, now, homeOf(plan.env));
  if (!plan.decision.use || result.source === "remote") return undefined;
  return hostedFallbackWarning({ reason: result.fallbackReason ?? "error", ...(result.fallbackDetail ? { detail: result.fallbackDetail } : {}), url: plan.decision.url });
}

/** Which generator supplied the scenarios, for the JSON output. */
export const generatorOf = (result: Pick<BrainResult, "source">): HostedGenerator => (result.source === "remote" ? "hosted" : "built-in");
