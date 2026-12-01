/** `0security policy status` and `0security policy refresh`: the central policy a runner applies (policy-distribution entitlement). */
import type { Command } from "commander";
import { recordAudit } from "@0/engine/storage";
import { CentralPolicyError } from "../central-policy/bundle.js";
import { readCentralConfig, centralPolicyRequested } from "../central-policy/config.js";
import { resolveCentralPolicy, type HttpGet } from "../central-policy/resolve.js";
import { policyStatus, statusLines, writeLastRun, type PolicyStatus } from "../central-policy/status.js";
import { policyDistributionRefusal } from "../enterprise-bridge.js";
import { finishWithError, UsageError } from "./output.js";

export interface PolicyDeps { out(text: string): void; err(text: string): void; env?: NodeJS.ProcessEnv; home?: string; now?: () => Date; get?: HttpGet }
export interface PolicyOptions { json?: boolean; minVersion?: string }

/** `--min-version` is the same as ZERO_POLICY_MIN_VERSION for this command. */
const withMin = (deps: PolicyDeps, options: PolicyOptions): PolicyDeps => (options.minVersion === undefined ? deps : { ...deps, env: { ...(deps.env ?? process.env), ZERO_POLICY_MIN_VERSION: options.minVersion } });

const defaults: PolicyDeps = { out: text => process.stdout.write(`${text}\n`), err: text => process.stderr.write(`${text}\n`) };

function currentStatus(deps: PolicyDeps): PolicyStatus {
  const refusal = policyDistributionRefusal();
  return policyStatus(deps.env ?? process.env, refusal ? { ok: false, message: refusal } : { ok: true }, deps.now?.() ?? new Date(), deps.home);
}

/** Offline: reads the configuration, the cache and the last run. Exit 0 when a configured policy is usable, 1 when it is not, 0 when none is configured. */
export function runPolicyStatus(options: PolicyOptions, deps: PolicyDeps = defaults): PolicyStatus {
  const status = currentStatus(deps);
  deps.out(options.json ? JSON.stringify(status, null, 2) : statusLines(status).join("\n"));
  process.exitCode = status.configured && status.problem ? 1 : 0;
  return status;
}

/** Fetches the policy now (the same checks as a run: license, signature, rollback, expiry), refreshes the cache, and shows the status. */
export async function runPolicyFetch(options: PolicyOptions, deps: PolicyDeps = defaults): Promise<void> {
  const env = deps.env ?? process.env;
  try {
    if (!centralPolicyRequested(env)) throw new UsageError("Set ZERO_POLICY_URL (or ZERO_POLICY_FILE) and ZERO_POLICY_KEY first; see `0security policy status`.");
    const refusal = policyDistributionRefusal();
    if (refusal) throw new UsageError(refusal);
    let resolution;
    try { resolution = await resolveCentralPolicy(readCentralConfig(env), { env, ...(deps.home ? { home: deps.home } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.get ? { get: deps.get } : {}) }); }
    catch (error) {
      if (error instanceof CentralPolicyError) {
        recordAudit({ actor: "central-policy", action: "policy.fetch_failed", subject: "central policy", outcome: "error", detail: { kind: error.kind, reason: error.message.slice(0, 200) } });
        writeLastRun({ at: (deps.now?.() ?? new Date()).toISOString(), command: "scan", result: "failed", error: error.message }, deps.home);
        throw new UsageError(`Central policy: ${error.message}`);
      }
      throw error;
    }
    if (!options.json) deps.out(`Fetched policy version ${resolution.bundle.version} (${resolution.source}), valid until ${resolution.bundle.expiresAt}.`);
    runPolicyStatus(options, deps);
  } catch (error) { finishWithError(error, deps, options.json); }
}

export function registerPolicyCommand(program: Command, deps: PolicyDeps = defaults): void {
  const policy = program.command("policy").description("The central policy this runner applies: status and refresh (policy-distribution entitlement)");
  policy.command("status")
    .description("Show where the policy comes from, its version, signature state, and what the last run applied or refused")
    .option("--json", "Print the status as JSON")
    .option("--min-version <n>", "Refuse a policy below this version (same as ZERO_POLICY_MIN_VERSION): a floor that does not depend on local state")
    .addHelpText("after", "\nOffline: reads the configuration, the cached bundle and the last run. A central policy binds only runs that fetch it with credentials (CI runners, managed machines); the free CLI without ZERO_POLICY_URL is not bound. Exit 1 when a configured policy cannot be used.")
    .action((options: PolicyOptions) => { runPolicyStatus(options, withMin(deps, options)); });
  policy.command("refresh")
    .description("Fetch the policy now, verify it against the pinned key, and refresh the cache")
    .option("--json", "Print the status as JSON")
    .option("--min-version <n>", "Refuse a policy below this version (same as ZERO_POLICY_MIN_VERSION): a floor that does not depend on local state")
    .addHelpText("after", "\nSets: ZERO_POLICY_URL or ZERO_POLICY_FILE, ZERO_POLICY_KEY or ZERO_POLICY_KEY_FILE, ZERO_POLICY_TOKEN, ZERO_POLICY_OFFLINE (fail-closed or last-known-good), ZERO_POLICY_PIN_VERSION, ZERO_POLICY_REPOSITORY, ZERO_POLICY_BUSINESS_UNIT. See docs/design/central-policy.md.")
    .action(async (options: PolicyOptions) => { await runPolicyFetch(options, withMin(deps, options)); });
}
