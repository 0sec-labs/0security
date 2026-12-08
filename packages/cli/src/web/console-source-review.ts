import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { buildInventory, runtimeFromPrivateWorkerBinding } from "@0/engine";
import { homeStateDir } from "@0/engine/shared";
import { centralPolicyRequested } from "../central-policy/config.js";
import { DEFAULT_BATCH_SIZE, shouldBatch } from "../scan-batched.js";
import { loadTierMap } from "../scan-tiers.js";
import { loadSettings } from "../state/settings.js";
import { z } from "zod";
import { runBoundedPiText } from "../commands/bounded-pi-text.js";
import { runPiSourceScan } from "../commands/scan-pi-source.js";
import { consoleExecutionProfile } from "../console-execution.js";
import { pinScanSource, resolvePinnedSourceDiff, type PinnedScanSource } from "../scan-pinned-source.js";
import { runPinnedPrepass } from "../scan-pinned-prepass.js";
import { pinPrDiff, type PinnedPrDiff } from "../scan-pinned-pr-diff.js";
import { reviewScopeFiles } from "../scan-review.js";
import { ConsoleGatewayError, type ManagedSession } from "./console-gateway-types.js";

const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const requestSchema = z.object({
  version: z.literal(1),
  head: revision.optional(),
  base: revision.optional(),
  remoteWorkspace: z.literal(true).optional(),
  remotePrepass: z.literal(true).optional(),
  remoteDiff: z.object({
    ref: z.string().min(1).max(256).regex(/^[A-Za-z0-9_@.][A-Za-z0-9_@.\/^~{}+\-]*$/),
    pr: z.boolean(),
  }).strict().optional(),
  paths: z.array(z.string().min(1).max(256)).min(1).max(40)
    .refine(paths => new Set(paths).size === paths.length, "Duplicate review paths").optional(),
}).strict().refine(input => (input.head === undefined) === (input.paths === undefined), "Exact paths require a pinned head").refine(input => !input.base || input.head, "A base requires a pinned head")
  .refine(input => !(input.remoteWorkspace && input.head), "Remote workspace selection is engine-owned")
  .refine(input => !(input.remoteDiff || input.remotePrepass) || input.remoteWorkspace, "Remote diff requires an engine-owned workspace");

export function validateSourceReviewInput(input: unknown): z.infer<typeof requestSchema> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new ConsoleGatewayError("Invalid bounded source review request.", 400);
  return parsed.data;
}

export function attachedSelectionKey(request: ReturnType<typeof validateSourceReviewInput>): string | undefined {
  if (!request.remoteDiff && !request.remotePrepass) return;
  const selection = [request.remoteDiff?.ref, request.remoteDiff?.pr];
  if (request.remotePrepass) selection.push(true);
  return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
}

export interface SourceReviewPreflight {
  version: 1;
  head: string;
  base?: string;
  files: number;
  model: string;
  maximumCostUsd: number;
}

export class EmptyRemoteSourceDiff extends ConsoleGatewayError {
  constructor(readonly head: string, readonly base: string) {
    super("No committed source additions or modifications were found in this remote diff.", 409);
  }
}

const notReady = () => new ConsoleGatewayError("This console session is not ready for a bounded source review.", 409);

interface ReviewAdmission {
  homeDir?: string;
  signal?: AbortSignal;
  sourceReviewCostCapUsd?: number;
  sourceReviewWorkspace?: string;
}

function assertReviewWorkspace(workspace: string, root: string | undefined): void {
  if (root === undefined) return;
  try {
    const path = relative(realpathSync.native(root), realpathSync.native(workspace));
    if (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) return;
  } catch { /* Refuse a workspace whose authorization cannot be checked. */ }
  throw new ConsoleGatewayError("The scan workspace is outside the engine's configured review workspace.", 403);
}

export async function prepareConsoleSourceReview(
  managed: ManagedSession,
  input: unknown,
  options: ReviewAdmission = {},
): Promise<{
  receipt: SourceReviewPreflight;
  source: PinnedScanSource;
  prDiff?: PinnedPrDiff;
  prepass?: Awaited<ReturnType<typeof runPinnedPrepass>>;
  run: typeof runBoundedPiText;
  ready(): boolean;
  workspacePath: string;
  budget: number;
  provider: string;
  selectionKey?: string;
}> {
  const request = validateSourceReviewInput(input);
  const { head, base, remoteWorkspace, remoteDiff, paths: requestedPaths } = request;
  const { workspacePath, runtime, session, costCeilingUsd, executionEpoch } = managed;
  const identity = runtime?.connectionIdentity();
  const ready = () => managed.status === "ready" && managed.execution.backend === "local" && managed.execution.status === "ready"
    && managed.execution.workspacePath === workspacePath && consoleExecutionProfile(options.homeDir) === "local"
    && !managed.turn && !managed.initialization && !managed.configuration && !managed.pendingConfiguration
    && !managed.pending.size && !managed.queued.length && !managed.forceStopBlocked && !managed.workflowDraining && !managed.workspaceError
    && !managed.modelRelayId && !managed.requiresModelRelay && !managed.workflowId && !managed.skillId && !managed.verifier
    && !managed.analysisOnly && !managed.focusedFinding && ["audit", "review", "report"].includes(managed.role)
    && !managed.initialMessages.length && session?.messages.length === 0 && managed.session === session
    && !managed.lastOutcome && managed.usage.inputTokens === 0 && managed.usage.outputTokens === 0
    && managed.executionEpoch === executionEpoch && managed.workspacePath === workspacePath && managed.costCeilingUsd === costCeilingUsd
    && managed.runtime === runtime && managed.runtime?.connectionIdentity() === identity;
  if (workspacePath) assertReviewWorkspace(workspacePath, options.sourceReviewWorkspace);
  const costCap = options.sourceReviewCostCapUsd;
  if (costCap !== undefined && costCeilingUsd !== undefined && costCeilingUsd > costCap) {
    throw new ConsoleGatewayError(`The requested scan budget is above this engine's $${costCap} review limit.`, 403);
  }
  if (!workspacePath || !runtime || !identity || !costCeilingUsd || !ready() || options.signal?.aborted) throw notReady();

  if (remoteWorkspace) {
    if (!options.sourceReviewWorkspace) throw new ConsoleGatewayError("Remote-only review requires an engine configured with --engine-workspace.", 403);
    const settings = loadSettings(options.homeDir, workspacePath);
    if (centralPolicyRequested(process.env) || loadTierMap(undefined, homeStateDir(options.homeDir)) || settings.findingsContext || settings.executedPocImage) {
      throw new ConsoleGatewayError("Remote-only bounded review is unavailable with the engine's configured scan policy or context.", 403);
    }
    if (!remoteDiff && shouldBatch(buildInventory(workspacePath), DEFAULT_BATCH_SIZE)) {
      throw new ConsoleGatewayError("This remote-only workspace requires batched review.", 403);
    }
  }

  const diff = remoteDiff ? await resolvePinnedSourceDiff(workspacePath, remoteDiff.ref) : undefined;
  if (remoteDiff && !diff) throw new ConsoleGatewayError("The engine could not resolve the diff on a clean Git checkout.", 403);
  if (!ready() || options.signal?.aborted) throw notReady();
  if (diff && !diff.paths.length) throw new EmptyRemoteSourceDiff(diff.head, diff.base);
  if (diff && shouldBatch(buildInventory(workspacePath, { only: new Set(diff.paths) }), DEFAULT_BATCH_SIZE)) {
    throw new ConsoleGatewayError("This remote-only diff requires batched review.", 403);
  }
  let runtimeForReview: ReturnType<typeof runtimeFromPrivateWorkerBinding>;
  try {
    if (realpathSync.native(workspacePath) !== workspacePath) throw notReady();
    const binding = runtime.exportPrivateWorkerBinding();
    // The provider must enforce the output ceiling on this exact endpoint.
    const endpoint = binding.baseUrl.replace(/\/$/, "");
    const qualified = (binding.provider === "openai" && binding.wireApi === "responses" && endpoint === "https://api.openai.com/v1")
      || (binding.provider === "anthropic" && binding.wireApi === "anthropic_messages" && endpoint === "https://api.anthropic.com");
    if (!qualified || binding.serverCompactionTokens !== undefined || binding.config.cyberAccessProgram !== undefined
      || binding.fallbackChain.length > 0 || (runtime.outputTokenLimit ?? 0) < 16 || binding.identity !== identity) throw notReady();
    const cap = Math.min(runtime.outputTokenLimit ?? 0, 4096);
    binding.env = { ...binding.env, ZERO_MAX_COMPLETION_TOKENS: String(cap), ZERO_LLM_FALLBACK: "",
      ZERO_LLM_MAX_RETRIES: "0", ZERO_LLM_429_MAX_RETRIES: "0", ZERO_LLM_STREAM_MAX_ATTEMPTS: "1",
      ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1" };
    runtimeForReview = runtimeFromPrivateWorkerBinding(binding);
  } catch { throw notReady(); }
  const inventory = reviewScopeFiles(workspacePath, diff?.paths ?? requestedPaths);
  const paths = requestedPaths ?? inventory;
  if (paths.some(path => !inventory.includes(path))) throw notReady();
  const source = await pinScanSource(workspacePath, paths, diff?.base ?? base, { changedPaths: diff?.paths });
  const expectedHead = diff?.head ?? head;
  if (!source || (expectedHead !== undefined && source.head !== expectedHead) || !ready() || options.signal?.aborted) throw notReady();

  const requiresPatch = Boolean(base || remoteDiff?.pr);
  const prDiff = requiresPatch ? await pinPrDiff(workspacePath, source) : undefined;
  if (requiresPatch && (!prDiff || (base && source.base !== base))) throw notReady();

  const prepass = request.remotePrepass ? await runPinnedPrepass(source, options.signal) : undefined;
  if (!ready() || options.signal?.aborted) throw notReady();

  let maximumCostUsd: number | undefined;
  const model = runtimeForReview.resolvedModel();
  const provider = runtimeForReview.resolvedProvider();
  if (!provider) throw notReady();
  const run: typeof runBoundedPiText = request => runBoundedPiText(request, () => runtimeForReview);
  await runPiSourceScan({ source, ...(prDiff ? { prDiff } : {}), model, provider, leads: prepass?.leads, budget: costCeilingUsd, timeoutMs: 10_000,
    signal: options.signal, beforeDispatch(ceiling) {
      if (Number.isFinite(ceiling) && ceiling > 0 && ceiling <= costCeilingUsd) maximumCostUsd = ceiling;
      return false; // Preflight never authorizes a model request.
    },
  }, run);
  if (maximumCostUsd === undefined || !ready() || options.signal?.aborted) throw notReady();
  try {
    if (realpathSync.native(workspacePath) !== workspacePath) throw notReady();
  } catch { throw notReady(); }
  assertReviewWorkspace(workspacePath, options.sourceReviewWorkspace);
  return { receipt: { version: 1, head: source.head, ...(source.base ? { base: source.base } : {}), files: source.files.length, model, maximumCostUsd },
    source, ...(prDiff ? { prDiff } : {}), prepass, run, ready, workspacePath, budget: costCeilingUsd, provider, selectionKey: attachedSelectionKey(request) };
}

export async function preflightConsoleSourceReview(managed: ManagedSession, input: unknown,
  options?: ReviewAdmission): Promise<SourceReviewPreflight> {
  return (await prepareConsoleSourceReview(managed, input, options)).receipt;
}
