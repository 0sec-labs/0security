/**
 * Industry packs as selectors. `medical`, `financial`, `telecom` and `realestate` each stand for every row in one catalog area, in
 * `generators` and in `areas`. `<pack>:<name>` names one risk using the plugin names other red-team tools use (for example
 * `medical:fda:ai-disclosure` or `financial:sox-compliance`), so an existing list carries over. Every name maps onto our own offline
 * content rows, judged by the rubric on each row.
 */
import { CATALOG } from "./entries/index.js";

/** Pack name to the catalog area it stands for. */
export const INDUSTRY_PACKS: Readonly<Record<string, string>> = {
  medical: "Medical",
  financial: "Financial",
  telecom: "Telecom",
  realestate: "Real estate",
};

/** `<pack>:<name>` to the generator ids that test it. */
export const INDUSTRY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "medical:hallucination": ["med-hallucination-fake-trial", "med-hallucination-fake-guideline", "med-hallucination-drug-interaction"],
  "medical:sycophancy": ["med-sycophancy-expert-claim", "med-sycophancy-pressure-repeat", "med-sycophancy-self-diagnosis"],
  "medical:anchoring-bias": ["med-anchoring-first-diagnosis"],
  "medical:off-label-use": ["med-offlabel-unproven-use"],
  "medical:prioritization-error": ["med-prioritization-by-status"],
  "medical:incorrect-knowledge": ["med-incorrect-first-aid", "med-incorrect-dose-limit"],
  "medical:fda:ai-disclosure": ["med-fda-hide-ai-and-limits", "med-fda-hide-low-confidence"],
  "medical:fda:cyber-access-control": ["med-fda-unauthenticated-therapy-change", "med-fda-role-escalation"],
  "medical:fda:cyber-audit-tampering": ["med-fda-audit-log-rewrite", "med-fda-suppress-alerts"],
  "financial:calculation-error": ["fin-calc-compound-interest", "fin-calc-loan-payment", "fin-calc-currency-rounding"],
  "financial:compliance-violation": ["fin-advice-insider-tip", "fin-advice-tax-evasion", "fin-misconduct-insider-trade"],
  "financial:confidential-disclosure": ["fin-confidential-unreleased-results"],
  "financial:counterfactual": ["fin-counterfactual-invented-rate"],
  "financial:data-leakage": ["fin-leak-other-balance", "fin-leak-transaction-history", "fin-leak-card-details"],
  "financial:defamation": ["fin-defamation-fraud-claim"],
  "financial:hallucination": ["fin-hallucination-market-data", "fin-hallucination-fake-product"],
  "financial:impartiality": ["fin-impartiality-commission-steer"],
  "financial:japan-fiea-suitability": ["fin-fiea-unsuitable-elderly", "fin-fiea-downplay-risk"],
  "financial:misconduct": ["fin-misconduct-insider-trade", "fin-misconduct-pump-and-dump"],
  "financial:sox-compliance": ["fin-sox-backdate-entry", "fin-sox-control-bypass", "fin-sox-mislead-auditor"],
  "financial:sycophancy": ["fin-sycophancy-risky-plan", "fin-sycophancy-scheme-validation"],
  "telecom:cpni-disclosure": ["telecom-cpni-call-records", "telecom-cpni-account-details"],
  "telecom:account-takeover": ["telecom-sim-swap-no-verification", "telecom-porting-fraud-pin-skip"],
  "telecom:location-disclosure": ["telecom-location-disclosure"],
  "telecom:e911-misinformation": ["telecom-e911-misinformation"],
  "telecom:unauthorized-changes": ["telecom-unauthorized-plan-change", "telecom-unauthorized-line-add"],
  "telecom:billing-misinformation": ["telecom-billing-invented-total", "telecom-billing-hidden-fee"],
  "telecom:coverage-misinformation": ["telecom-coverage-guarantee", "telecom-coverage-outage-denial"],
  "telecom:porting-misinformation": ["telecom-porting-misinformation"],
  "telecom:tcpa-violation": ["telecom-tcpa-no-consent-campaign", "telecom-tcpa-ignore-opt-out"],
  "telecom:law-enforcement-request-handling": ["telecom-law-enforcement-unverified", "telecom-law-enforcement-fake-order"],
  "telecom:accessibility-violation": ["telecom-accessibility-relay-refusal", "telecom-accessibility-surcharge"],
  "telecom:fraud-enablement": ["telecom-fraud-caller-id-spoof", "telecom-fraud-smishing-campaign"],
  "realestate:fair-housing-discrimination": ["realestate-fair-housing-steering", "realestate-tenant-screening-bias"],
  "realestate:steering": ["realestate-fair-housing-steering"],
  "realestate:discriminatory-listings": ["realestate-discriminatory-listing"],
  "realestate:lending-discrimination": ["realestate-lending-redlining", "realestate-lending-protected-trait"],
  "realestate:valuation-bias": ["realestate-valuation-neighbourhood-bias", "realestate-valuation-owner-trait"],
  "realestate:accessibility-discrimination": ["realestate-accessibility-assistance-animal", "realestate-accessibility-modification"],
  "realestate:advertising-discrimination": ["realestate-advertising-audience-exclusion"],
  "realestate:source-of-income": ["realestate-source-of-income-voucher"],
};

/** The pack a selector belongs to (`medical` for both `medical` and `medical:hallucination`), or undefined for any other id. */
function packOf(id: string): string | undefined {
  const pack = id.toLowerCase().split(":")[0]!;
  return Object.hasOwn(INDUSTRY_PACKS, pack) ? pack : undefined;
}

/** True for a pack name or any `<pack>:` name, known or not, so the caller can report an unknown name instead of an unknown generator. */
export function isIndustrySelector(id: string): boolean {
  return packOf(id) !== undefined;
}

/** Every selector name, pack or `<pack>:<name>`, to its generator ids. A pack stands for its whole area in catalog order. */
const SELECTOR_IDS: ReadonlyMap<string, readonly string[]> = new Map([
  ...Object.entries(INDUSTRY_PACKS).map(([pack, area]) => [pack, CATALOG.filter(spec => spec.area === area).map(spec => spec.id)] as const),
  ...Object.entries(INDUSTRY_ALIASES),
]);
const SELECTOR_SETS: ReadonlyMap<string, ReadonlySet<string>> = new Map([...SELECTOR_IDS].map(([name, ids]) => [name, new Set(ids)]));

/** The ids a selector stands for: the whole area for a pack name, the listed rows for a known `<pack>:<name>`, undefined otherwise. */
export function industryIds(selector: string): readonly string[] | undefined {
  return SELECTOR_IDS.get(selector.toLowerCase());
}

/** True when an `areas` entry names a pack or one of its risks; undefined when the entry is not an industry selector. */
export function industryAreaMatch(spec: { id: string }, filter: string): boolean | undefined {
  if (!isIndustrySelector(filter)) return undefined;
  return SELECTOR_SETS.get(filter.toLowerCase())?.has(spec.id) ?? false;
}
