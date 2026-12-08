export interface HarnessMeterInput {
  turn: number;
  /** Prompt tokens of the most recent model call (the live context size). */
  contextTokens: number;
  /** The model's context window, when the runtime knows it. */
  contextWindowTokens?: number;
  inputTokens: number;
  /** Cache-read share of `inputTokens`; omitted from the line when unknown or zero. */
  cachedInputTokens?: number;
  outputTokens: number;
  /** Omitted from the line when unknown. */
  costUsd?: number;
  elapsedMs: number;
}

const known = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;

/**
 * The passive per-turn meter: the only thing the loop adds around the model.
 * `[harness] turn 4 | context 12840 / 200000 tokens | total in 41200 (cached 30000) out 3100 | $0.1234 | 2.3 min elapsed`
 * Unknown parts (window, cached, cost) are left out.
 */
export function formatHarnessMeter(m: HarnessMeterInput): string {
  const window = known(m.contextWindowTokens) ? ` / ${Math.round(m.contextWindowTokens)}` : "";
  const cached = known(m.cachedInputTokens) ? ` (cached ${Math.round(m.cachedInputTokens)})` : "";
  const parts = [
    `[harness] turn ${m.turn}`,
    `context ${Math.round(m.contextTokens)}${window} tokens`,
    `total in ${Math.round(m.inputTokens)}${cached} out ${Math.round(m.outputTokens)}`,
  ];
  if (known(m.costUsd)) parts.push(`$${m.costUsd.toFixed(4)}`);
  parts.push(`${(Math.max(0, m.elapsedMs) / 60_000).toFixed(1)} min elapsed`);
  return parts.join(" | ");
}
