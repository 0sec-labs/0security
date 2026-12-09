import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UNTRUSTED_GIT_BASE_CONFIG, type ConsoleRuntime } from "@0/engine";
import { enforceCentralPolicy, type Enforced } from "../central-policy/enforce.js";
import { centralPolicyRequested } from "../central-policy/config.js";
import { repoIdentifier } from "../scan-tiers.js";
import { usesEnvironmentApiKey } from "../commands/bounded-pi-text.js";
import { ConsoleGatewayError } from "./console-gateway-types.js";

export async function applyEngineSourcePolicy(input: {
  workspacePath: string; runtime: Pick<ConsoleRuntime, "resolvedModel" | "resolvedProvider" | "exportPrivateWorkerBinding">;
  command?: "scan" | "fix"; skill: string; expectedPolicyDigest?: string; attachedPolicyEnvelope?: string;
  budget: number; timeoutMs: number; options: { dbPath?: string; homeDir?: string };
}): Promise<{ budget: number; timeoutMs: number; fixPolicy?: Enforced["fixPolicy"]; scanCapUsd?: number }> {
  const { workspacePath, runtime, command = "scan", skill, budget, timeoutMs, options } = input;
  const { expectedPolicyDigest } = input;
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
    if (expectedPolicyDigest) throw new ConsoleGatewayError("The engine has no signed central policy to match the client's policy.", 403);
    return { budget, timeoutMs };
  }
  try {
    const model = runtime.resolvedModel();
    const provider = runtime.resolvedProvider();
    const enforced = await enforceCentralPolicy({
      command, scanRoots: [workspacePath], dbPath: options.dbPath, expectedScopedDigest: expectedPolicyDigest, attachedPolicyEnvelope: input.attachedPolicyEnvelope,
      detectRepo: async () => repoIdentifier((await promisify(execFile)("git",
        ["-C", workspacePath, ...UNTRUSTED_GIT_BASE_CONFIG, "remote", "get-url", "origin"], { timeout: 5000 })).stdout),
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
