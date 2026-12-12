/**
 * Framework presets. A preset maps the controls or categories of a published framework to generator ids and areas of the catalog so a
 * run can be aimed at, say, the OWASP LLM Top 10 and so the controls nothing tests can be listed as gaps.
 *
 * A mapping is a coverage aid, not a compliance determination. Passing the mapped generators does not show conformity with a framework,
 * and a framework control with no generator is a gap in what this open catalog tests, not a finding about the agent.
 */

/** How well the control list was checked against the publisher. */
export type Verification =
  /** Item ids and titles compared on the retrieval date with the publisher's own text (official document, EUR-Lex, data file). */
  | "verified-primary"
  /** The primary source was unreachable or paywalled; ids and titles agree across at least two independent secondary sources. Never upgrade without reading the primary. */
  | "verified-secondary"
  /** Titles are from the maintainer's knowledge only, or secondary sources disagree. */
  | "unverified";

export interface FrameworkSource { url: string; retrieved: string; note?: string }

export interface FrameworkControl {
  /** The publisher's identifier, such as LLM01, ASI03 or AML.T0051. */
  id: string;
  title: string;
  /** Other names that select this control in a spec, such as the slugs another red-team tool uses for it. */
  aliases?: string[];
  /** Generator ids. Ids that do not exist in the catalog (yet) are reported, never fatal. */
  generators?: string[];
  /** Case-insensitive prefixes of generator areas, as in the catalog's area filter ("Memory" also takes "Memory (trigger)"). */
  areas?: string[];
  /** Why the mapping is partial, or why there is none. Shown next to gaps. */
  note?: string;
  /** One line on why the mapped tests belong to this control. Required for every mapped control of the report frameworks (NIST AI RMF, EU AI Act, ISO/IEC 42001). */
  rationale?: string;
}

export interface Framework {
  /** What `--framework` takes: "owasp:llm", "gdpr" and so on. */
  id: string;
  name: string;
  version: string;
  source: FrameworkSource;
  verification: Verification;
  /** Where the control list came from beyond the main source, when that matters. */
  verificationNote?: string;
  /** The tag framework name used on catalog generators, when the catalog tags with this framework. Matched by control id. */
  catalogTagFramework?: string;
  controls: FrameworkControl[];
}

export const MAPPING_DISCLAIMER = "A framework mapping is a coverage aid, not a compliance determination. It shows which controls have a generator in this catalog, not whether an agent or organization conforms to the framework.";
/** Retrieval date of entries checked by the first pass. */
export const RETRIEVED = "2026-12-03";
/** Retrieval date of entries re-checked against primary sources in the verification pass. */
export const RETRIEVED_VERIFIED = "2026-12-04";
