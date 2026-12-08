import { realpathSync } from "node:fs";
import { runtimeFromPrivateWorkerBinding } from "@0/engine";
import { z } from "zod";
import { runBoundedPiText } from "../commands/bounded-pi-text.js";
import { runPiSourceScan } from "../commands/scan-pi-source.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { pinScanSource } from "../scan-pinned-source.js";
import { reviewScopeFiles } from "../scan-review.js";
import { ConsoleGatewayError, type ManagedSession } from "./console-gateway-types.js";

const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const requestSchema = z.object({
  version: z.literal(1),
  head: revision,
  paths: z.array(z.string().min(1).max(256)).min(1).max(40)
    .refine(paths => new Set(paths).size === paths.length, "Duplicate review paths"),
}).strict();

export interface SourceReviewPreflight {
  version: 1;
  head: string;
  files: number;
  model: string;
  maximumCostUsd: number;
}

const notReady = () => new ConsoleGatewayError("This console session is not ready for a bounded source review.", 409);

export async function preflightConsoleSourceReview(
  managed: ManagedSession,
  input: unknown,
  options: { homeDir?: string; signal?: AbortSignal } = {},
): Promise<SourceReviewPreflight> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new ConsoleGatewayError("Invalid bounded source review request.", 400);
  const { head, paths } = parsed.data;
  const { workspacePath, runtime, session, costCeilingUsd, executionEpoch } = managed;
  const identity = runtime?.connectionIdentity();
  const ready = () => managed.status === "ready" && managed.execution.backend === "local" && managed.execution.status === "ready"
    && managed.execution.workspacePath === workspacePath && consoleExecutionProfile(options.homeDir) === "local"
    && !managed.turn && !managed.initialization && !managed.configuration && !managed.pendingConfiguration
    && !managed.pending.size && !managed.queued.length && !managed.forceStopBlocked && !managed.workflowDraining
    && !managed.modelRelayId && !managed.requiresModelRelay && !managed.workflowId && !managed.skillId && !managed.verifier
    && !managed.analysisOnly && !managed.focusedFinding && ["audit", "review", "report"].includes(managed.role)
    && !managed.initialMessages.length && session?.messages.length === 0 && managed.session === session
    && !managed.lastOutcome && managed.usage.inputTokens === 0 && managed.usage.outputTokens === 0
    && managed.executionEpoch === executionEpoch && managed.workspacePath === workspacePath && managed.costCeilingUsd === costCeilingUsd
    && managed.runtime === runtime && managed.runtime?.connectionIdentity() === identity;
  if (!workspacePath || !runtime || !identity || !costCeilingUsd || !ready() || options.signal?.aborted) throw notReady();

  let runtimeForReview: ReturnType<typeof runtimeFromPrivateWorkerBinding>;
  try {
    if (realpathSync.native(workspacePath) !== workspacePath) throw notReady();
    const binding = runtime.exportPrivateWorkerBinding();
    // The provider must enforce the output ceiling on this exact endpoint.
    if (binding.provider !== "openai" || binding.wireApi !== "responses" || binding.baseUrl.replace(/\/$/, "") !== "https://api.openai.com/v1"
      || binding.serverCompactionTokens !== undefined || binding.config.cyberAccessProgram !== undefined
      || binding.fallbackChain.length > 0 || !runtime.outputTokenLimit || binding.identity !== identity) throw notReady();
    const cap = Math.min(runtime.outputTokenLimit, 4096);
    binding.env = { ...binding.env, ZERO_MAX_COMPLETION_TOKENS: String(cap), ZERO_LLM_FALLBACK: "",
      ZERO_LLM_MAX_RETRIES: "0", ZERO_LLM_429_MAX_RETRIES: "0", ZERO_LLM_STREAM_MAX_ATTEMPTS: "1",
      ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1" };
    runtimeForReview = runtimeFromPrivateWorkerBinding(binding);
  } catch { throw notReady(); }
  const source = await pinScanSource(workspacePath, paths);
  if (!source || source.head !== head || !ready() || options.signal?.aborted) throw notReady();
  const inScope = new Set(reviewScopeFiles(workspacePath, paths));
  if (paths.some(path => !inScope.has(path))) throw notReady();

  let maximumCostUsd: number | undefined;
  const model = runtimeForReview.resolvedModel();
  await runPiSourceScan({ source, model, provider: "openai", budget: costCeilingUsd, timeoutMs: 10_000,
    signal: options.signal, beforeDispatch(ceiling) {
      if (Number.isFinite(ceiling) && ceiling > 0 && ceiling <= costCeilingUsd) maximumCostUsd = ceiling;
      return false; // Preflight never authorizes a model request.
    },
  }, request => runBoundedPiText(request, () => runtimeForReview));
  if (maximumCostUsd === undefined || !ready() || options.signal?.aborted) throw notReady();
  try {
    if (realpathSync.native(workspacePath) !== workspacePath) throw notReady();
  } catch { throw notReady(); }
  return { version: 1, head: source.head, files: source.files.length, model, maximumCostUsd };
}
