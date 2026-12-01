import { UsageError } from "./commands/output.js";

/** A flag value that must be a whole number (no sign, no decimals). Undefined when the flag is absent. */
export const wholeNumber = (value: string | undefined, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value.trim())) throw new UsageError(`${flag} must be a whole number.`);
  return Number(value);
};
