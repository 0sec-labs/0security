const VERDICTS = ["confirmed", "not-reproduced", "blocked"] as const;
type Verdict = typeof VERDICTS[number];

export type LiveVerdictView = {
  verdict: Verdict;
  /** `live: not-reproduced on <origin>, <date>`. */
  line: string;
  /** What the verdict does and does not say. */
  note: string;
};

const NOTES: Record<Verdict, string> = {
  confirmed: "The replayed request showed the finding on the running app. The code-based verdict is unchanged.",
  "not-reproduced": "This is not a false positive: the preview may lack the data, auth or config. The code-based verdict is unchanged.",
  blocked: "Nothing was concluded: the check did not run to a result. The code-based verdict is unchanged.",
};

/** What the console shows of the live verdict the API returns on a finding. Anything malformed shows nothing. */
export function liveVerdictView(value: unknown): LiveVerdictView | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { verdict, target, checkedAt } = value as { verdict?: unknown; target?: unknown; checkedAt?: unknown };
  if (!VERDICTS.includes(verdict as Verdict) || typeof target !== "string" || typeof checkedAt !== "string") return null;
  const date = /^\d{4}-\d{2}-\d{2}/.exec(checkedAt)?.[0];
  if (!date) return null;
  return { verdict: verdict as Verdict, line: `live: ${verdict} on ${target}, ${date}`, note: NOTES[verdict as Verdict] };
}
