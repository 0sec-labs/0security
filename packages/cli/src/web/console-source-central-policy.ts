import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UNTRUSTED_GIT_BASE_CONFIG, type ConsoleRuntime } from "@0/engine";
import { enforceCentralPolicy, scopedPolicyDigest, type Enforced } from "../central-policy/enforce.js";
import { centralPolicyRequested, readCentralConfig } from "../central-policy/config.js";
import { resolveCentralPolicy } from "../central-policy/resolve.js";
import { ciRepository } from "../central-policy/identity.js";
import { scopeRules } from "../central-policy/scope.js";
import { policyDistributionRefusal } from "../enterprise-bridge.js";
import { repoIdentifier } from "../scan-tiers.js";
import { usesEnvironmentApiKey } from "../commands/bounded-pi-text.js";
import { ConsoleGatewayError } from "./console-gateway-types.js";

async function workspaceRepository(workspacePath: string): Promise<string | undefined> {
  return repoIdentifier((await promisify(execFile)("git",
    ["-C", workspacePath, ...UNTRUSTED_GIT_BASE_CONFIG, "remote", "get-url", "origin"], { timeout: 5000 })).stdout);
}

/** Read the verified engine scope for a batch plan that has no model session. */
export async function resolveEngineBatchPolicyDigest(workspacePath: string, home?: string): Promise<string | undefined> {
  if (!centralPolicyRequested(process.env)) return undefined;
  try {
    if (policyDistributionRefusal()) throw new Error("Central policy distribution is unavailable.");
    const config = readCentralConfig(process.env, [workspacePath]);
    const resolution = await resolveCentralPolicy(config, { home });
    const repo = config.repo ?? ciRepository(process.env) ?? await workspaceRepository(workspacePath).catch(() => undefined);
    if (!repo && resolution.bundle.document.unknownRepository === "deny") throw new Error("The central policy denies unknown repositories.");
    const scoped = scopeRules(resolution.bundle.document, { repo, businessUnit: config.businessUnit });
    return scopedPolicyDigest({ resolution, scoped });
  } catch {
    throw new ConsoleGatewayError("The engine could not verify its central policy for batch planning.", 403);
  }
}

export async function applyEngineSourcePolicy(input: {
  workspacePath: string; runtime: Pick<ConsoleRuntime, "resolvedModel" | "resolvedProvider" | "exportPrivateWorkerBinding">;
  command?: "scan" | "fix"; skill: string; expectedPolicyDigest?: string; enginePolicyDigest?: string; attachedPolicyEnvelope?: string;
  budget: number; timeoutMs: number; options: { dbPath?: string; homeDir?: string };
}): Promise<{ budget: number; timeoutMs: number; fixPolicy?: Enforced["fixPolicy"]; scanCapUsd?: number }> {
  const { workspacePath, runtime, command = "scan", skill, budget, timeoutMs, options } = input;
  const { expectedPolicyDigest, enginePolicyDigest } = input;
  if (expectedPolicyDigest && enginePolicyDigest && expectedPolicyDigest !== enginePolicyDigest) {
    throw new ConsoleGatewayError("The engine batch plan does not match the CLI's signed policy.", 403);
  }
  const expectedScopedDigest = expectedPolicyDigest ?? enginePolicyDigest;
  const fromClient = process.env.ZERO_SOURCE_REVIEW_POLICY_FROM_CLIENT === "1";
  const configured = centralPolicyRequested(process.env);
  if (fromClient && configured) {
    throw new ConsoleGatewayError("Choose either an engine policy source or client-supplied policy bundles.", 403);
  }
  if (fromClient && (!input.attachedPolicyEnvelope || !expectedPolicyDigest)) {
    throw new ConsoleGatewayError("The engine requires a signed client policy bundle and its scoped fingerprint.", 403);
  }
  if (!fromClient && input.attachedPolicyEnvelope !== undefined) {
    throw new ConsoleGatewayError("The engine does not accept client-supplied policy bundles.", 403);
  }
  if (!configured && !fromClient) {
    if (expectedScopedDigest) throw new ConsoleGatewayError("The engine has no signed central policy to match the client's policy.", 403);
    return { budget, timeoutMs };
  }
  try {
    const model = runtime.resolvedModel();
    const provider = runtime.resolvedProvider();
    const enforced = await enforceCentralPolicy({
      command, scanRoots: [workspacePath], dbPath: options.dbPath, expectedScopedDigest, attachedPolicyEnvelope: input.attachedPolicyEnvelope,
      detectRepo: () => workspaceRepository(workspacePath),
      request: () => ({
        command, model, modelTyped: true, provider, skill,
        providerKeyInEnv: usesEnvironmentApiKey(runtime, process.env),
        budgetUsd: budget, budgetTyped: true, timeoutSeconds: timeoutMs / 1000, timeoutTyped: true,
        exploit: [], sandboxNetwork: false, repoIgnores: false, scopeSuppress: false,
      }),
      err: () => {},
    }, process.env, { home: options.homeDir });
    const effective = enforced?.outcome.effective;
    if (effective?.model !== undefined && effective.model !== model) {
      throw new Error("The engine's selected model differs from the central policy model.");
    }
    // The matched CLI applies the verified threshold to its final report after aggregation and scope filtering.
    // Engine responses retain raw findings and never mark out-of-scope results suppressed.
    if (effective?.failOn !== undefined && !expectedPolicyDigest) {
      throw new Error("This central policy requires CLI enforcement of report or exit behavior.");
    }
    return { fixPolicy: enforced?.fixPolicy, scanCapUsd: enforced?.scoped.rules.budgets?.maxScanUsd, budget: Math.min(budget, effective?.budgetUsd ?? budget),
      timeoutMs: Math.min(timeoutMs, (effective?.timeoutSeconds ?? timeoutMs / 1000) * 1000) };
  } catch {
    throw new ConsoleGatewayError("The engine's central policy did not admit this bounded source review.", 403);
  }
}


export function attachedSourceBatchKey(workspace: string, head: string, base: string | undefined, batchId: string): string {
  return createHash("sha256").update(JSON.stringify([workspace, head, base, batchId])).digest("hex");
}
