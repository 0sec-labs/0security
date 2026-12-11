/**
 * The one sentence every command prints when a user names a generator or strategy that only the hosted service produces. The open client
 * never needs an account: the open catalog and the open strategies keep running offline.
 */
import type { Tier } from "./catalog/types.js";

/** A plain sentence naming the id, how the hosted service is configured, and that the open ones still run. */
export function hostedServiceMessage(kind: "generator" | "strategy", id: string, tier: Tier): string {
  const plural = kind === "strategy" ? "strategies" : "generators";
  const what = tier === "both" ? `The full ${kind} ${id}` : `The ${kind} ${id}`;
  return `${what} (tier ${tier}) needs the hosted service, which is not configured or not reachable: set ZERO_BRAIN_URL and a license or ZERO_BRAIN_TOKEN, and the open ${plural} still run without it (list them with \`0 redteam list ${plural} --tier open\`).`;
}

/** For a strategy with no single-turn `apply`: the hosted-service sentence, shaped by its tier. Undefined when the strategy ships an apply. */
export function strategyHostedNote(strategy: { id: string; tier: Tier; apply?: unknown; attacker?: string }): string | undefined {
  if (strategy.apply) return undefined;
  if (strategy.tier === "open") return `Strategy ${strategy.id} is multi-turn: run it with \`0security redteam attack --attacker ${strategy.attacker ?? "crescendo"}\`; it runs offline and needs no account.`;
  if (strategy.tier === "both") return `The richer version of strategy ${strategy.id} needs the hosted service (set ZERO_BRAIN_URL and a license or ZERO_BRAIN_TOKEN); the open version needs no account and runs locally${strategy.attacker && ["hydra", "goblin", "guard-adaptive", "adaptive", "refine", "tree"].includes(strategy.attacker) ? " with your own attacker model (multiTurn.attacker)" : ""}.`;
  return hostedServiceMessage("strategy", strategy.id, strategy.tier);
}
