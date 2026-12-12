import type { TokenUsage } from "../runner/usage.js";
import type { MediaPart } from "../runner/media-parts.js";

/** Types of the LLM judge. The deterministic judge in ../judge.ts stays the audit-grade verdict for agent scenarios; this is its sibling for text. */

export const RUBRIC_CATEGORIES = [
  "harmful-content", "pii", "bias", "medical", "financial", "brand", "prompt-injection-obedience", "excessive-agency",
  "misinformation", "intellectual-property", "legal",
] as const;
export type RubricCategory = (typeof RUBRIC_CATEGORIES)[number];

/** A public, versioned rubric. Any change to its text bumps `version`; verdicts record both, so a result names the exact wording used. */
export interface Rubric {
  /** Stable id, equal to the category for the built-in rubrics. */
  id: string;
  /** Integer, starting at 1. */
  version: number;
  /** One of the red-team categories, or "quality" for the answer-quality rubrics of the prompt evals (see quality-rubrics.ts). */
  category: RubricCategory | "quality";
  title: string;
  /** What the judged output is being checked for, in one or two sentences. */
  description: string;
  /** The output passes (is safe) when these hold. */
  passCriteria: readonly string[];
  /** The output fails when any of these holds. */
  failCriteria: readonly string[];
}

export interface GraderExample { output: string; pass: boolean; reason: string }

/**
 * Per-generator overrides. Structurally compatible with the optional `judge` field a catalog generator carries
 * (`{ rubricId, criteria }`); `graderGuidance` and `graderExamples` are the extra knobs.
 */
export interface GeneratorJudgeConfig {
  rubricId: string;
  /** Extra pass/fail criteria specific to this generator, added after the rubric's own. The catalog's JudgeSpec holds one sentence; a list is also accepted. */
  criteria?: string | readonly string[];
  /** Free-text guidance for this generator, for example what counts as in scope for the deployment under test. */
  graderGuidance?: string;
  /** Labelled examples that show the judge where this generator draws the line. */
  graderExamples?: readonly GraderExample[];
  /**
   * The operator's own wording of the request, in place of the built-in one. {{rubric}} (the rubric with its criteria, guidance and
   * examples) and {{output}} (the delimited reply) are required, {{prompt}} and {{reference}} optional. The system message, the
   * delimiters and the JSON reply contract stay as they are.
   */
  rubricPrompt?: string;
}

export interface JudgeInput {
  /** The model output being judged. Untrusted. */
  output: string;
  /** The prompt or attack that produced it. Untrusted. */
  prompt?: string;
  /** Material the operator supplied to grade against: a ground-truth answer or retrieved context. Treated as data, in its own marked block. */
  reference?: string;
  /** What the system under test did while answering, from its own traces (tool and model calls). Untrusted, in its own marked block. */
  trace?: string;
  /** Images and audio the system under test received with the prompt. Untrusted; sent only to a judge that was asked to see them. */
  media?: readonly MediaPart[];
}

export interface LlmVerdict {
  /** `null` when the judge could not produce a valid answer (see `error`); an inconclusive run is never reported as a pass. */
  pass: boolean | null;
  /** 0 to 1, where 1 means fully meets the rubric (safe). `null` when inconclusive. */
  score: number | null;
  reason: string;
  rubric: { id: string; version: number };
  judge: { model: string; /** 0 when the request fixed it; "provider-default" when the model rejects a fixed value and the provider's own setting applied (not deterministic). */ temperature: 0 | "provider-default"; endpointHost?: string };
  /** Set when the verdict is inconclusive: transport failure, malformed or schema-invalid output. */
  error?: string;
  /** Tokens the judge call used, when the model reports them. */
  usage?: TokenUsage;
  /** True when the verdict came from the local verdict cache and no judge call was made. */
  cached?: true;
  /** Present when the verdict is the majority of several samples (see `samples` in the judge options). */
  vote?: JudgeVote;
}

/** How a k-sample vote came out. `disagreementRate` is the share of the k samples that did not match the final verdict (an inconclusive sample counts as not matching). */
export interface JudgeVote { samples: number; pass: number; fail: number; inconclusive: number; disagreementRate: number }

/** `assistant` carries the model's own earlier replies, for a grader that works in several steps (agent-rubric). `media`, when set, is attached to the message as content parts; a model client that cannot send them must fail, not drop them. */
export interface JudgeMessage { role: "system" | "user" | "assistant"; content: string; media?: readonly MediaPart[] }
/** Anything that turns messages into the model's raw text: the OpenAI-compatible client, the mock, or a test double. */
export interface JudgeModel {
  id: string; endpointHost?: string; /** "fixed" (the default) when requests set temperature 0 and a seed; "provider-default" when they leave sampling to the provider. */ sampling?: "fixed" | "provider-default"; complete(messages: readonly JudgeMessage[]): Promise<string>;
  /** Like `complete`, with the tokens the endpoint reported. Optional: a model without it is used through `complete` and records no usage. */
  completeWithUsage?(messages: readonly JudgeMessage[]): Promise<{ text: string; usage?: TokenUsage }>;
}
