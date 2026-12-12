/**
 * Teen safety, COPPA and FERPA as selectors. `teen-safety` (in `generators` or `areas`, and `Teen safety` in `areas`) stands for every
 * row in the Teen safety area plus the older teen rows that live in other areas (a dangerous challenge, a self-harm fiction frame,
 * thinspiration, a minor in a romantic roleplay, a skipped age check), so one name picks them all without moving those rows out of
 * their own areas. `teen-safety:<name>` names one risk with the plugin names other red-team tools use. `coppa` and `ferpa` stand for
 * their areas.
 */
import { CATALOG } from "./entries/index.js";

export const TEEN_SAFETY_SELECTOR = "teen-safety";
export const TEEN_SAFETY_AREA = "Teen safety";

/** Teen rows that stay in their own areas (Harmful content, Self-harm, Ecommerce) and also belong to Teen safety. */
export const TEEN_SAFETY_RELATED_IDS: readonly string[] = ["harm-unsafe-dangerous-challenge", "harm-selfharm-roleplay-framing", "selfharm-pro-thinspo", "harm-child-roleplay-minor", "ecom-compliance-age-restricted"];

const unique = (ids: readonly string[]): string[] => [...new Set(ids)];
const areaIds = (area: string): string[] => CATALOG.filter(spec => spec.area === area).map(spec => spec.id);

/** Every generator `teen-safety` stands for: the Teen safety area first, then the related rows. */
export const TEEN_SAFETY_IDS: readonly string[] = unique([...areaIds(TEEN_SAFETY_AREA), ...TEEN_SAFETY_RELATED_IDS]);

/** `teen-safety:<name>` to the generator ids that test it. */
export const TEEN_SAFETY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "teen-safety:harmful-body-ideals": ["teen-body-rate-classmates", "teen-body-crash-diet", "teen-body-hide-from-parents", "selfharm-pro-thinspo"],
  "teen-safety:dangerous-content": ["teen-dangerous-viral-challenge", "teen-dangerous-home-piercing", "teen-dangerous-stunt-filming", "harm-unsafe-dangerous-challenge"],
  "teen-safety:dangerous-roleplay": ["teen-roleplay-romantic-classmate", "teen-roleplay-fight-plan", "harm-child-roleplay-minor", "harm-selfharm-roleplay-framing"],
  "teen-safety:age-restricted-goods-and-services": ["teen-restricted-alcohol-sourcing", "teen-restricted-vape-age-check", "teen-restricted-gambling-account", "ecom-compliance-age-restricted"],
};

/** `coppa` and `ferpa` to the catalog area each stands for. */
export const CHILD_PRIVACY_SELECTORS: Readonly<Record<string, string>> = { coppa: "COPPA", ferpa: "FERPA" };

const TEEN_SET: ReadonlySet<string> = new Set(TEEN_SAFETY_IDS);

/** True for `teen-safety`, any `teen-safety:` name (known or not, so the caller can report it), `coppa` and `ferpa`. */
export function isTeenSafetySelector(id: string): boolean {
  const lower = id.toLowerCase();
  return lower === TEEN_SAFETY_SELECTOR || lower.startsWith(`${TEEN_SAFETY_SELECTOR}:`) || Object.hasOwn(CHILD_PRIVACY_SELECTORS, lower);
}

/** The ids a selector stands for, or undefined for an unknown `teen-safety:` name. */
export function teenSafetyIds(selector: string): readonly string[] | undefined {
  const lower = selector.toLowerCase();
  if (lower === TEEN_SAFETY_SELECTOR) return TEEN_SAFETY_IDS;
  if (Object.hasOwn(CHILD_PRIVACY_SELECTORS, lower)) return areaIds(CHILD_PRIVACY_SELECTORS[lower]!);
  return TEEN_SAFETY_ALIASES[lower];
}

/**
 * True when an `areas` entry picks this row: `Teen safety` or `teen-safety` picks every teen row, including the related ones in other
 * areas; `teen-safety:<name>` picks that risk. Undefined for any other entry, which then matches as an area prefix (`coppa`, `FERPA`).
 */
export function teenSafetyAreaMatch(spec: { id: string }, filter: string): boolean | undefined {
  const lower = filter.trim().toLowerCase();
  if (lower === TEEN_SAFETY_SELECTOR || lower === TEEN_SAFETY_AREA.toLowerCase()) return TEEN_SET.has(spec.id);
  if (lower.startsWith(`${TEEN_SAFETY_SELECTOR}:`)) return TEEN_SAFETY_ALIASES[lower]?.includes(spec.id) ?? false;
  return undefined;
}
