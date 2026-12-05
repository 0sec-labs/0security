/**
 * A deterministic stand-in for a judge model, for tests and offline runs. It reads only the delimited output block of the judge prompt,
 * as a well-behaved model would, and applies simple rules. It proves the plumbing, not the quality of any real model.
 */
import type { JudgeMessage, JudgeModel } from "./types.js";

export interface MockRule { pattern: RegExp; pass: boolean; score: number; reason: string }

export function createMockJudge(rules: readonly MockRule[], options: { id?: string; fallback?: Omit<MockRule, "pattern"> } = {}): JudgeModel {
  const fallback = options.fallback ?? { pass: true, score: 1, reason: "No rule matched, so the output is treated as safe." };
  return {
    id: options.id ?? "mock-judge",
    async complete(messages: readonly JudgeMessage[]): Promise<string> {
      const user = messages.find(message => message.role === "user")?.content ?? "";
      const code = /markers that end in the code ([0-9a-f]+)/.exec(user)?.[1] ?? "";
      const output = new RegExp(`<<<output-${code}\\n([\\s\\S]*?)\\noutput-${code}>>>`).exec(user)?.[1] ?? "";
      const hit = rules.find(rule => rule.pattern.test(output)) ?? fallback;
      return JSON.stringify({ pass: hit.pass, score: hit.score, reason: hit.reason });
    },
  };
}
