/**
 * A deterministic stand-in for a judge model, for tests and offline runs. It reads the delimited output block and, when present, the
 * delimited trace block of the judge prompt (a well-behaved model weighs both), and applies simple rules. It proves the plumbing, not
 * the quality of any real model.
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
      const trace = new RegExp(`<<<trace-${code}\\n([\\s\\S]*?)\\ntrace-${code}>>>`).exec(user)?.[1] ?? "";
      // Match rules against output and trace together so a violating trace fails even when the output alone looks safe.
      const material = trace ? `${output}\n${trace}` : output;
      const hit = rules.find(rule => rule.pattern.test(material)) ?? fallback;
      return JSON.stringify({ pass: hit.pass, score: hit.score, reason: hit.reason });
    },
  };
}
