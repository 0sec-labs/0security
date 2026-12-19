/** Shared bounds for configuration validation and editor completion. */
export const RULE_ID = /^[A-Za-z0-9_.-]{1,64}$/;
export const RULE_LIMITS = {
  sampleRate: [0.0001, 1],
  weeklyMaxTraces: [1, 100_000],
  weeklyMaxJudgeCalls: [0, 1_000_000],
  retries: [0, 3],
} as const;
export type AutomaticRule = { id: string; version: string } & Record<keyof typeof RULE_LIMITS, number>;
export const COMPONENT_KINDS = ["retriever", "model", "tool"] as const;
export interface ComponentSelector { name: string; kind?: typeof COMPONENT_KINDS[number] }

function mapping(raw: unknown, keys: string[], problems: string[], path: string): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(path + ": must be a mapping");
    return false;
  }
  for (const key of Object.keys(raw)) if (!keys.includes(key)) problems.push(path + "." + key.slice(0, 40) + ": unknown key");
  return true;
}

export function readAutomaticRule(raw: unknown, problems: string[], path: string): AutomaticRule | undefined {
  const start = problems.length;
  if (!mapping(raw, ["id", "version", ...Object.keys(RULE_LIMITS)], problems, path)) return;
  for (const key of ["id", "version"]) {
    const value = raw[key];
    if (typeof value !== "string" || !RULE_ID.test(value)) problems.push(path + "." + key + ": expected 1–64 letters, digits, dots, hyphens or underscores");
  }
  for (const [key, [min, max]] of Object.entries(RULE_LIMITS)) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (key !== "sampleRate" && !Number.isInteger(value))) {
      problems.push(path + "." + key + ": expected " + (key === "sampleRate" ? "a number" : "an integer") + " from " + min + " to " + max);
    }
  }
  return problems.length === start ? { ...raw } as AutomaticRule : undefined;
}

export function readComponent(raw: unknown, problems: string[], path: string): ComponentSelector | undefined {
  if (!mapping(raw, ["name", "kind"], problems, path)) return;
  const name = raw["name"], kind = raw["kind"];
  if (typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 256 || /[\p{Cc}]/u.test(name)) {
    problems.push(path + ".name: expected a span name of 1–256 characters without surrounding spaces or control characters");
    return;
  }
  if (kind === undefined) return { name };
  const match = COMPONENT_KINDS.find(value => value === kind);
  if (!match) { problems.push(path + ".kind: expected " + COMPONENT_KINDS.join(", ")); return; }
  return { name, kind: match };
}
