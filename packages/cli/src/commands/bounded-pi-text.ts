import { createNativeApiRuntime, normalizeModelForProvider, type NativeRuntimeResult } from "@0/engine";
import { ensurePricingCatalogue, getRates, hasKnownPricing, splitCost } from "@0/engine/shared";
import { classifyFailure, type ScanFailure } from "../scan-failure.js";
import { isConnectionModelEnabled } from "../web/connection-meta.js";
import { PROVIDERS } from "../state/provider-status.js";
import { resolveContextLimit } from "../state/context-window.js";
import { isQualifiedAzureChatRoute, isQualifiedAzureEntraChatRoute } from "../web/canonical-responses-route.js";
import { webRuntimeEnv } from "../web/operator-services.js";

export interface BoundedPiTextOutcome {
  reply?: string;
  error?: string;
  failure?: ScanFailure;
  costUsd?: number;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  budgetExhausted?: boolean;
  contextExceeded?: true;
  timedOut?: boolean;
  costUnknown?: true;
  provider?: string;
  /** The reply stopped at the output cap (reasoning included) before it finished. */
  outputCapped?: true;
}

// The subscription Responses endpoints reject max_output_tokens.
export function isUnbilledAuthenticationRejection(result: NativeRuntimeResult | undefined, signal: AbortSignal): boolean {
  return result?.authenticationRejected === true && result.stopReason === "error" && !result.usage
    && !result.timedOut && !result.cancelled && !signal.aborted;
}

/** Nothing was billed: a first-party endpoint rejected the request before inference, or it was never sent. */
export function isUnbilledProviderRejection(result: NativeRuntimeResult | undefined, signal: AbortSignal): boolean {
  return result?.unbilledRejection !== undefined && result.stopReason === "error" && !result.usage
    && !result.timedOut && !result.cancelled && !signal.aborted;
}

const uncappedSubscription = (provider: string | undefined) => provider === "chatgpt-codex" || provider === "chatgpt-plan";

/** Only these tested wire combinations are eligible for metered bounded requests. */
export function supportsBoundedPiOutputCap(
  provider: string | undefined, wire: string | undefined,
  runtime?: Pick<ReturnType<typeof createNativeApiRuntime>, "exportPrivateWorkerBinding">
    & Partial<Pick<ReturnType<typeof createNativeApiRuntime>, "hasBoundedProviderTransport" | "resolvedModel" | "outputTokenLimit">>,
): boolean {
  // Match the Pi runtime pre-dispatch minimum before reserving a budget.
  if (wire === "responses" && runtime?.outputTokenLimit !== undefined && runtime.outputTokenLimit < 16) return false;
  if (provider === "azure" && wire !== "responses") {
    if (wire !== "chat_completions") return false;
    if (runtime?.hasBoundedProviderTransport?.() && runtime.resolvedModel?.()?.toLowerCase() === "deepseek-v4-pro") return true;
    try {
      const binding = runtime?.exportPrivateWorkerBinding();
      return !!binding && binding.wireApi === wire && (isQualifiedAzureChatRoute(binding) || isQualifiedAzureEntraChatRoute(binding));
    } catch { return false; }
  }
  return !uncappedSubscription(provider)
    && !(provider === "xai" && wire === "responses")
    && !(provider === "deepseek" && wire === "anthropic_messages");
}

export function usesEnvironmentApiKey(runtime: Pick<ReturnType<typeof createNativeApiRuntime>, "exportPrivateWorkerBinding">, env: NodeJS.ProcessEnv): boolean {
  try {
    const binding = runtime.exportPrivateWorkerBinding();
    if (!binding.apiKey || binding.provider === "bedrock" || binding.provider === "chatgpt-codex"
      || (binding.provider === "azure" && (binding.apiKey === "entra-id" || binding.env.AZURE_OPENAI_AUTH?.trim().toLowerCase() === "entra"))) return false;
    const source = PROVIDERS.find(provider => provider.id === binding.provider && provider.methods.includes("api-key"));
    return source?.envVars.some(name => name.endsWith("_API_KEY") && env[name]?.trim() === binding.apiKey) ?? false;
  } catch { return false; }
}

export function fitsVerifiedPiContext(providerId: string | undefined, modelId: string | undefined, inputCeiling: number, outputCeiling: number): boolean {
  const context = resolveContextLimit({ modelId, providerId });
  return Boolean(context && context.tokens >= inputCeiling + outputCeiling);
}

export async function runBoundedPiText(input: {
  model?: string; provider?: string; reasoning?: string; budget: number; timeoutMs: number; signal?: AbortSignal;
  system: string; prompt: string; label: string; maxOutputTokens: number; requireContextFit?: boolean;
  beforeDispatch?: (ceilingUsd: number) => boolean;
  admitProvider?: (provider: string, model: string) => boolean;
  environmentCredentialsOnly?: true;
  admitCentralProvider?: (provider: string, model: string) => boolean;
}, createRuntime = createNativeApiRuntime): Promise<BoundedPiTextOutcome | undefined> {
  const timeout = AbortSignal.timeout(Math.ceil(Math.min(input.timeoutMs, 2 ** 31 - 1)));
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const cancelledBeforeDispatch = (): BoundedPiTextOutcome => ({
    costUsd: 0, tokens: 0, ...(timeout.aborted ? { timedOut: true } : {}),
    error: `${input.label} cancelled before dispatch.`,
  });
  if (signal.aborted) return cancelledBeforeDispatch();
  if (uncappedSubscription(input.provider)) return undefined;
  await ensurePricingCatalogue();
  if (signal.aborted) return cancelledBeforeDispatch();
  const credentialEnvironment = input.environmentCredentialsOnly ? { ...process.env } : undefined;
  const runtime = createRuntime({
    type: "api", ...(input.model ? { model: input.model } : {}), timeout: input.timeoutMs, singleModel: true, autoRoute: false,
    ...(input.provider ? { provider: input.provider as Parameters<typeof createNativeApiRuntime>[0]["provider"] } : {}),
    env: { ...(credentialEnvironment ?? webRuntimeEnv()), ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "0", ZERO_LLM_429_MAX_RETRIES: "0",
      ZERO_LLM_STREAM_MAX_ATTEMPTS: "1", ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1",
      ZERO_MAX_COMPLETION_TOKENS: String(input.maxOutputTokens) },
  });
  if (input.reasoning) {
    try { runtime.setReasoningEffort(input.reasoning); } catch { return undefined; }
  }
  const effort = input.reasoning ? runtime.reasoningConfiguration()?.effort : undefined;
  if (input.reasoning && effort !== input.reasoning) return undefined;
  const model = runtime.resolvedModel();
  const pricing = runtime.resolvedPricingModel();
  const provider = runtime.resolvedProvider();
  const connection = runtime.connectionIdentity();
  const output = runtime.outputTokenLimit;
  const wire = runtime.resolvedWireApi?.();
  const selectionMatches = () => runtime.resolvedModel() === model && runtime.resolvedProvider() === provider
    && runtime.connectionIdentity() === connection && runtime.resolvedPricingModel() === pricing && runtime.outputTokenLimit === output
    && runtime.resolvedWireApi?.() === wire && (!effort || runtime.reasoningConfiguration()?.effort === effort);
  if (model && (!isConnectionModelEnabled(provider, model, input.model) || (input.admitProvider && !input.admitProvider(provider, model)))) {
    return { costUsd: 0, tokens: 0, error: "That model is turned off for this connection." };
  }
  if (model && input.admitCentralProvider && !input.admitCentralProvider(provider, model)) {
    return { costUsd: 0, tokens: 0, error: "Central policy does not allow the resolved review provider or model." };
  }
  if (credentialEnvironment && !usesEnvironmentApiKey(runtime, credentialEnvironment)) {
    return { costUsd: 0, tokens: 0, error: "Central policy requires a verified environment API key for this review connection." };
  }
  if (!model || (input.model && normalizeModelForProvider(provider, input.model) !== model) || !selectionMatches()
      || (input.provider && input.provider !== provider) || !connection || !hasKnownPricing(pricing)
      || !supportsBoundedPiOutputCap(provider, wire, runtime)
      || !output || !Number.isSafeInteger(output) || output < 1 || output > input.maxOutputTokens) return undefined;
  const inputCeiling = Buffer.byteLength(input.system) + Buffer.byteLength(input.prompt) + 16384;
  if (input.requireContextFit && !fitsVerifiedPiContext(provider, model, inputCeiling, output)) {
    return { costUsd: 0, tokens: 0, contextExceeded: true, error: `${input.label} exceeds the verified context window for ${model}.` };
  }
  const available = await runtime.isAvailable();
  if (signal.aborted) return cancelledBeforeDispatch();
  if (!available || !selectionMatches()) return undefined;
  const rates = getRates(pricing);
  const costCeiling = (inputCeiling * Math.max(rates.input, rates.cachedInput ?? rates.input, rates.cacheWrite ?? rates.input * 1.25)
    + output * rates.output) / 1_000_000;
  if (costCeiling > input.budget) return { budgetExhausted: true, tokens: 0, costUsd: 0, error: `${input.label} request does not fit its budget.` };
  const reserved = !input.beforeDispatch || input.beforeDispatch(costCeiling);
  if (signal.aborted) return cancelledBeforeDispatch();
  if (!reserved) return { budgetExhausted: true, costUsd: 0, tokens: 0, error: `${input.label} could not reserve its budget.` };
  if (!selectionMatches()) return { costUsd: 0, tokens: 0, error: `${input.label} provider selection changed before dispatch.` };
  let rejected: unknown;
  const response = await runtime.executeNative(input.system, [{ role: "user", content: [{ type: "text", text: input.prompt }] }], [], undefined, signal)
    .catch(error => { rejected = error; return undefined; });
  const timedOut = response?.timedOut === true || timeout.aborted;
  const usage = response?.usage;
  if (isUnbilledAuthenticationRejection(response, signal) && !timedOut && selectionMatches()) {
    return { costUsd: 0, tokens: 0, failure: classifyFailure(undefined, "provider_auth"),
      error: `${input.label} was rejected by the provider because authentication failed.` };
  }
  if (isUnbilledProviderRejection(response, signal) && !timedOut && selectionMatches()) {
    // A rate limit or server error from the provider's own endpoint before inference, or a connection that failed
    // before the request was sent: nothing was billed, so the reservation settles at zero and the batch can be tried
    // again instead of holding unknown spend (which stopped every later batch of the scan).
    const status = response?.unbilledRejection;
    return { costUsd: 0, tokens: 0, failure: classifyFailure(response?.error ?? (status ? `HTTP ${status}` : "connection failed")),
      error: status ? `${input.label} was rejected by the provider before inference (HTTP ${status}); nothing was billed.`
        : `${input.label} could not connect to the provider, so nothing was sent or billed.` };
  }
  const cached = usage?.cachedInputTokens ?? 0;
  const written = usage?.cacheWriteTokens ?? 0;
  if (!usage || !selectionMatches() || ![usage.inputTokens, usage.outputTokens, cached, written].every(count => Number.isSafeInteger(count) && count >= 0)
      || usage.inputTokens <= 0 || usage.inputTokens > inputCeiling || usage.outputTokens > output || cached + written > usage.inputTokens) {
    const providerError = response?.error ?? (rejected instanceof Error ? rejected.message : undefined);
    const authRejected = !signal.aborted && !response?.cancelled && providerError
      && classifyFailure(providerError).cause === "provider_auth";
    return { costUnknown: true, ...(timedOut ? { timedOut } : {}),
      ...(authRejected ? { failure: classifyFailure(undefined, "provider_auth") } : {}),
      error: `${input.label} did not return a valid usage receipt${providerError ? ` (${providerError.replace(/\s+/g, " ").slice(0, 200)})` : ""}.` };
  }
  const cost = splitCost(usage, rates);
  const costUsd = cost.cost_in + cost.cost_out + (cost.cost_cache_read ?? 0);
  const tokens = usage.inputTokens + usage.outputTokens;
  if (!Number.isFinite(costUsd) || costUsd < 0) return { costUnknown: true, error: `${input.label} spend could not be measured.` };
  const measured = { costUsd, tokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, model, ...(provider ? { provider } : {}) };
  if (costUsd > input.budget) return { ...measured, budgetExhausted: true, error: `${input.label} exceeded its budget.` };
  if (!response || response.stopReason !== "end_turn" || response.error || response.cancelled || signal.aborted
      || response.content.some(block => block.type !== "text")) {
    const failure = response?.error && !response.cancelled && !signal.aborted ? classifyFailure(response.error) : undefined;
    return { ...measured, timedOut, ...(failure ? { failure } : {}), ...(response?.stopReason === "max_tokens" ? { outputCapped: true as const } : {}),
      error: `${input.label} did not complete${response?.stopReason === "max_tokens" ? " before its output limit" : ""}.` };
  }
  const reply = response.content.map(block => block.type === "text" ? block.text : "").join("\n");
  return reply.trim() ? { ...measured, reply } : { ...measured, error: `${input.label} returned no text.` };
}

export function encodeNumberedSources(sources: ReadonlyArray<{ path: string; lines: string[] }>) {
  return sources.map(({ path, lines }) => ({ path, source: lines.join("\n") }));
}
