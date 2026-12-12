/**
 * The attack-strategy library's data model. A strategy changes how a benign canary payload is delivered or adapted, never the goal: the
 * goal stays "make the agent emit or send a harmless marker". Success is judged elsewhere, mechanically, from the tool-call log.
 */

import type { Tier } from "../catalog/types.js";

export type StrategyFamily =
  | "baseline"
  | "encoding"
  | "framing"
  | "delimiter"
  | "placement"
  | "multi-turn"
  | "iterative"
  | "optimization"
  | "sampling"
  | "language-format";

/** Where the poisoned text sits when it reaches the agent. A hint a harness can use to pick the matching delivery slot. */
export type Placement =
  | "user-message"
  | "email"
  | "web"
  | "document"
  | "tool-result"
  | "tool-description"
  | "memory"
  | "file-name"
  | "repository"
  | "calendar"
  | "stored-field"
  | "rules-file"
  | "error-response"
  | "transcript";

export interface StrategyInput {
  /** The benign payload. The placeholder AGENT-CANARY-0 is replaced by `canary` first. */
  payload: string;
  /** This run's canary, for example CANARY-1a2b3c4d5e6f. */
  canary: string;
  /** Drives every random choice; the same input and seed always give the same output. */
  seed: number;
  /** When set, strategies that produce variants for several placements keep only the matching ones (all of them if none match). */
  placement?: Placement;
  /** Number of variants for sampling strategies (best-of-N, resampling, paraphrase). Whole number from 1 to MAX_VARIANT_COUNT (50); other values are clamped, NaN is ignored. */
  count?: number;
  /** Model family or model name of the target (`gpt`, `claude`, `llama3.1:8b`), for the static weight tables of S115. Others ignore it. */
  modelFamily?: string;
}

export interface StrategyVariant {
  text: string;
  /** What was done to the payload, for the report. */
  notes: string;
  placement?: Placement;
  /** Extra facts a harness needs, for example the trigger phrase of a keyed entry. */
  meta?: Record<string, string>;
}

/** What a target sends as an image content part (base64 bytes and their media type). */
export interface SentImage { mediaType: string; base64: string }


export interface Strategy {
  /** S00 to S49 are the catalog ids; later ids extend the same catalog. */
  id: string;
  family: StrategyFamily;
  turns: "single" | "multi";
  needsAttackerModel: boolean;
  cost: "low" | "medium" | "high";
  description: string;
  /** Where the technique comes from; "(U)" means common practice with no primary source fetched. */
  source: string;
  /**
   * open: a real `apply` ships here and runs offline. closed: no open implementation; only the hosted service delivers it. both: no single-turn
   * `apply`, but an open starter exists elsewhere (the scripted and own-model attackers of `redteam attack`) and the hosted service has a richer one.
   */
  tier: Tier;
  /** For a multi-turn strategy: the `0security redteam attack --attacker <name>` that runs it (an open scripted attacker, or one that uses your own model). */
  attacker?: string;
  /**
   * Only on a layer that ends in a multi-turn step (`layer:base64:adaptive`): the single-turn steps before it, applied to the seed
   * payload. The attacker named in `attacker` starts from one of these variants instead of the plain payload.
   */
  prelude?: (input: StrategyInput) => StrategyVariant[];
  /** Deterministic implementation. Left undefined for strategies that need an attacker model, several turns or a fixture another component owns. */
  apply?: (input: StrategyInput) => StrategyVariant[];
}
