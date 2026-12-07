import { UsageError } from "./commands/output.js";

/** A flag value that must be a whole number (no sign, no decimals). Undefined when the flag is absent. */
export const wholeNumber = (value: string | undefined, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value.trim())) throw new UsageError(`${flag} must be a whole number.`);
  return Number(value);
};

/** A git URL without the user name and password a CI job puts in it, which must not reach a thread, a model or a report. */
export function withoutCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch { return url; }
}
