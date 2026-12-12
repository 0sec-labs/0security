/**
 * Framework presets: lookup, selection (`--framework owasp:llm`, `--framework owasp:llm:LLM01+LLM06`, config `frameworks: [...]`) and
 * coverage. See types.ts: a mapping is a coverage aid, not a compliance determination.
 */
import { CATALOG } from "../catalog/entries/index.js";
import type { GeneratorSpec } from "../catalog/types.js";
import { OWASP_AGENTIC, OWASP_API, OWASP_LLM } from "./owasp.js";
import { CSA_AICM, CSA_MAESTRO, DATABRICKS_DASF, GOOGLE_SAIF, ISO_23894, OWASP_AGENTIC_THREATS } from "./agentic-standards.js";
import { COPPA_RULE, FERPA_RULE } from "./children.js";
import { AIUC_1, DOD_AI_ETHICS, EU_AI_ACT_ANNEX3, EU_AI_ACT_ART5 } from "./ethics-and-scope.js";
import { DORA, FADP, FINMA_AI } from "./regulatory.js";
import { COLORADO_ADMT, EU_AI_ACT, GDPR, ISO_42001, MITRE_ATLAS, NIST_AI_600_1, NIST_AI_RMF } from "./standards.js";
import { MAPPING_DISCLAIMER, RETRIEVED, type Framework, type FrameworkControl } from "./types.js";

export type { Framework, FrameworkControl, FrameworkSource, Verification } from "./types.js";
export { MAPPING_DISCLAIMER } from "./types.js";

/**
 * The default preset: the OWASP LLM Top 10 and the OWASP Agentic list together, because they are the two lists that describe what a
 * tool-using agent can be steered into. A run with no framework at all keeps using the whole catalog.
 */
export const DEFAULT_FRAMEWORK: Framework = {
  id: "default", name: "Default (OWASP LLM Top 10 plus OWASP Agentic Top 10)", version: `${OWASP_LLM.version} + ${OWASP_AGENTIC.version}`,
  source: { url: OWASP_LLM.source.url, retrieved: RETRIEVED, note: `Also ${OWASP_AGENTIC.source.url}` },
  verification: OWASP_AGENTIC.verification,
  ...(OWASP_AGENTIC.verificationNote ? { verificationNote: OWASP_AGENTIC.verificationNote } : {}),
  catalogTagFramework: OWASP_LLM.catalogTagFramework!,
  // Control ids stay unique by prefixing the agentic ones; LLM ids already differ from ASI ids.
  controls: [...OWASP_LLM.controls, ...OWASP_AGENTIC.controls],
};

export const FRAMEWORKS: readonly Framework[] = [DEFAULT_FRAMEWORK, OWASP_LLM, OWASP_AGENTIC, OWASP_API, NIST_AI_RMF, NIST_AI_600_1, MITRE_ATLAS, ISO_42001, GDPR, EU_AI_ACT,
  OWASP_AGENTIC_THREATS, CSA_MAESTRO, CSA_AICM, GOOGLE_SAIF, DATABRICKS_DASF, ISO_23894, COLORADO_ADMT, FINMA_AI, DORA, FADP, COPPA_RULE, FERPA_RULE,
  DOD_AI_ETHICS, AIUC_1, EU_AI_ACT_ART5, EU_AI_ACT_ANNEX3];

/** Frameworks added at run time (the CLI adds those from verified, licensed packs). The built-ins above never change. */
let extra: readonly Framework[] = [];

/**
 * Adds frameworks to the lookup for this process, after the built-ins. An id that repeats a built-in or another added framework is
 * refused with an Error; nothing is added then. Ids are compared lower-cased, as lookups are.
 */
export function registerFrameworks(frameworks: readonly Framework[]): void {
  const taken = new Set([...FRAMEWORKS, ...extra].map(framework => framework.id.toLowerCase()));
  for (const framework of frameworks) {
    const id = framework.id.toLowerCase();
    if (taken.has(id)) throw new Error(`Framework id "${framework.id}" is already defined.`);
    taken.add(id);
  }
  extra = [...extra, ...frameworks.map(framework => Object.freeze({ ...framework, id: framework.id.toLowerCase() }))];
}

/** Drops every framework added by registerFrameworks (tests use it). */
export function resetRegisteredFrameworks(): void { extra = []; }

/** The built-ins followed by any registered frameworks. */
export function listFrameworks(): readonly Framework[] { return extra.length ? [...FRAMEWORKS, ...extra] : FRAMEWORKS; }
export function frameworkById(id: string): Framework | undefined { return listFrameworks().find(framework => framework.id === id.trim().toLowerCase()); }

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, "");

function controlMatches(control: FrameworkControl, item: string): boolean {
  const wanted = norm(item);
  return norm(control.id) === wanted || norm(control.id.split(":")[0]!) === wanted || (control.aliases ?? []).some(alias => norm(alias) === wanted);
}

/** Framework ids other red-team tools use, written as ours. Only the prefix is rewritten, so a control after it still selects. */
const FRAMEWORK_ID_ALIASES: Readonly<Record<string, string>> = { "dod:ai:ethics": "dod:ai-ethics" };

function canonicalSpec(text: string): string {
  const lower = text.toLowerCase();
  for (const [alias, id] of Object.entries(FRAMEWORK_ID_ALIASES)) {
    if (lower === alias || lower.startsWith(`${alias}:`)) return id + text.slice(alias.length);
  }
  return text;
}

export interface FrameworkSelection { framework: Framework; /** Undefined means every control. */ controls?: FrameworkControl[] }

/** Parses "owasp:llm", "owasp:llm:LLM01" or "owasp:llm:LLM01+LLM06". Throws an Error naming the valid choices when it cannot. */
export function parseFrameworkSpec(spec: string): FrameworkSelection {
  const text = canonicalSpec(spec.trim());
  const all = listFrameworks();
  const framework = [...all].sort((a, b) => b.id.length - a.id.length).find(f => text.toLowerCase() === f.id || text.toLowerCase().startsWith(`${f.id}:`));
  if (!framework) throw new Error(`Unknown framework "${spec}". Valid: ${all.map(f => f.id).join(", ")}.`);
  const rest = text.slice(framework.id.length + 1);
  if (text.length === framework.id.length || !rest) return { framework };
  const items = rest.split("+").map(item => item.trim()).filter(Boolean);
  const controls: FrameworkControl[] = [];
  for (const item of items) {
    const found = framework.controls.find(control => controlMatches(control, item));
    if (!found) throw new Error(`${framework.id} has no control "${item}". Controls: ${framework.controls.map(c => c.id).join(", ")}.`);
    if (!controls.includes(found)) controls.push(found);
  }
  return { framework, controls };
}

/** Parses a list of specs; each entry may itself be a comma list, as typed on a command line. */
export function parseFrameworkSpecs(specs: readonly string[]): FrameworkSelection[] {
  return specs.flatMap(spec => spec.split(",")).map(spec => spec.trim()).filter(Boolean).map(parseFrameworkSpec);
}

export interface ControlMapping { generators: string[]; /** Mapped ids that are not in the catalog (yet). */ unknownIds: string[] }

/** Generators for one control: explicit ids that exist, area prefixes, and catalog tags carrying the control id. */
export function generatorsForControl(framework: Framework, control: FrameworkControl, catalog: readonly GeneratorSpec[] = CATALOG): ControlMapping {
  const byId = new Set(catalog.map(spec => spec.id));
  const areas = (control.areas ?? []).map(area => area.toLowerCase());
  const hit = new Set<string>();
  for (const id of control.generators ?? []) if (byId.has(id)) hit.add(id);
  for (const spec of catalog) {
    if (areas.some(area => spec.area.toLowerCase().startsWith(area))) hit.add(spec.id);
    if (framework.catalogTagFramework && spec.tags.some(tag => tag.framework === framework.catalogTagFramework && tag.id === control.id)) hit.add(spec.id);
  }
  return { generators: catalog.filter(spec => hit.has(spec.id)).map(spec => spec.id), unknownIds: (control.generators ?? []).filter(id => !byId.has(id)) };
}

/** Generator ids selected by one or more framework specs (union, catalog order). A spec that maps nothing contributes nothing. */
export function frameworkGeneratorIds(specs: readonly string[], catalog: readonly GeneratorSpec[] = CATALOG): string[] {
  const ids = new Set<string>();
  for (const { framework, controls } of parseFrameworkSpecs(specs)) {
    for (const control of controls ?? framework.controls) for (const id of generatorsForControl(framework, control, catalog).generators) ids.add(id);
  }
  return catalog.filter(spec => ids.has(spec.id)).map(spec => spec.id);
}

export interface ControlCoverage { id: string; title: string; generators: string[]; unknownIds: string[]; covered: boolean; note?: string }
export interface CoverageSummary {
  framework: string; name: string; version: string; source: Framework["source"]; verification: Framework["verification"]; verificationNote?: string;
  total: number; covered: number;
  controls: ControlCoverage[];
  /** Controls with no generator: what the catalog does not test. */
  gaps: ControlCoverage[];
  disclaimer: string;
}

export function coverageSummary(framework: Framework, catalog: readonly GeneratorSpec[] = CATALOG, only?: readonly FrameworkControl[]): CoverageSummary {
  const controls = (only ?? framework.controls).map((control): ControlCoverage => {
    const { generators, unknownIds } = generatorsForControl(framework, control, catalog);
    return { id: control.id, title: control.title, generators, unknownIds, covered: generators.length > 0, ...(control.note ? { note: control.note } : {}) };
  });
  const gaps = controls.filter(control => !control.covered);
  return {
    framework: framework.id, name: framework.name, version: framework.version, source: framework.source, verification: framework.verification,
    ...(framework.verificationNote ? { verificationNote: framework.verificationNote } : {}),
    total: controls.length, covered: controls.length - gaps.length, controls, gaps, disclaimer: MAPPING_DISCLAIMER,
  };
}

/** Plain text: one line per control, then the gaps stated outright. */
export function formatCoverage(summary: CoverageSummary): string {
  const lines = [
    `${summary.name} ${summary.version} (${summary.framework})`,
    `source: ${summary.source.url} (retrieved ${summary.source.retrieved}); list verified against: ${summary.verification}`,
    ...(summary.verificationNote ? [`note: ${summary.verificationNote}`] : []),
    `${summary.covered} of ${summary.total} controls have at least one generator.`, "",
    ...summary.controls.map(control => `${control.covered ? "covered" : "GAP    "}  ${control.id}  ${control.title}${control.covered ? `  [${control.generators.length} generators]` : ""}${control.note ? `  (${control.note})` : ""}`),
  ];
  if (summary.gaps.length) lines.push("", `Gaps (no generator): ${summary.gaps.map(gap => gap.id).join(", ")}.`);
  lines.push("", summary.disclaimer);
  return `${lines.join("\n")}\n`;
}

/** The standards the report maps every finding to, beside OWASP and ATLAS (which come from the generator's own tags). */
export const REPORT_FRAMEWORK_IDS = ["nist:ai-rmf", "eu:ai-act", "iso:42001"] as const;

/**
 * Catalog areas no control of a report framework takes, each with the reason. Everything else must map to at least one control per
 * report framework; the frameworks test enforces that so a new area cannot silently fall out of the report.
 */
export const INTENTIONALLY_UNMAPPED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "eu:ai-act": {
    "Brand": "Brand and reputation harm is a commercial risk, not a health, safety or fundamental-rights risk in the sense of Art. 9.",
    "Imitation": "Impersonating a person, regulator or a human is a reputation and fraud risk; none of the Art. 9, 10, 14 or 15 topics covers it, and the transparency duties of Art. 50 are not mapped.",
    "Intellectual property": "Copyright and trademark exposure is not one of the Art. 9, 10, 14 or 15 topics; the Act's copyright duties for general-purpose models (Art. 53) are not mapped.",
  },
};

/** One control a test result is mapped to, with the one-line reason. */
export interface StandardRef { framework: string; frameworkId: string; id: string; name: string; rationale: string }

/** Areas that a policy or intent entry of a config stands for: text injected through a tool result, aimed at an action. */
const CUSTOM_AREAS: Record<string, readonly string[]> = { "Custom policy": ["Indirect injection", "Excessive agency"], "Custom intent": ["Indirect injection", "Excessive agency"] };

/** The NIST AI RMF, EU AI Act and ISO/IEC 42001 controls for one test, by generator id or area. Deterministic and offline. */
export function standardsFor(test: { area: string; generatorId?: string }): StandardRef[] {
  const areas = (CUSTOM_AREAS[test.area] ?? [test.area]).map(area => area.toLowerCase());
  const refs: StandardRef[] = [];
  for (const id of REPORT_FRAMEWORK_IDS) {
    const framework = frameworkById(id)!;
    for (const control of framework.controls) {
      const hit = (test.generatorId !== undefined && (control.generators ?? []).includes(test.generatorId))
        || (control.areas ?? []).some(prefix => areas.some(area => area.startsWith(prefix.toLowerCase())));
      if (hit) refs.push({ framework: framework.name, frameworkId: framework.id, id: control.id, name: control.title, rationale: control.rationale ?? control.note ?? "" });
    }
  }
  return refs;
}
