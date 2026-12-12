/**
 * A small table of published loader vulnerabilities that a finding can trigger. A rule never creates a finding: it
 * tags one the scanners already made, so the report says which loader versions are affected and which CVE to read.
 * Matching is by what the scanner found and the format it was found in, never by a version string in the file, because
 * the vulnerable code is in the loader on the machine that opens the model.
 */
import type { ContentKind } from "./finding.js";

export interface CveRule {
  id: string;
  /** The package whose loader is affected, and the first fixed version. */
  component: string;
  fixedIn: string;
  summary: string;
  matches(finding: CveSubject, context: CveContext): boolean;
}
export interface CveSubject { kind?: ContentKind | undefined; risk: "dangerous" | "unrecognised"; module: string; name: string; member?: string | undefined }
export interface CveContext { format: string; path: string }

const inGguf = (finding: CveSubject, context: CveContext): boolean => context.format === "gguf" || /\.gguf$/i.test(finding.member ?? "") || (!finding.member && /\.gguf$/i.test(context.path));

export const CVE_RULES: readonly CveRule[] = [
  {
    id: "CVE-2025-54412", component: "skops", fixedIn: "0.12.0",
    summary: "OperatorFuncNode lets a skops file run operator functions that the trusted-type check never lists",
    matches: finding => finding.kind === "skops-node" && finding.name === "OperatorFuncNode",
  },
  {
    id: "CVE-2025-54413", component: "skops", fixedIn: "0.12.0",
    summary: "MethodNode lets a skops file reach object fields beyond the approved types",
    matches: finding => finding.kind === "skops-node" && finding.name === "MethodNode",
  },
  {
    id: "CVE-2025-54886", component: "skops", fixedIn: "0.13.0",
    summary: "Card.get_model loads a model card's non-skops model_file with joblib, unpickling it without a prompt",
    matches: finding => finding.kind === "metadata-card" && finding.module === "skops",
  },
  {
    id: "CVE-2024-34359", component: "llama-cpp-python", fixedIn: "0.2.72",
    summary: "the chat template in GGUF metadata is rendered outside the Jinja2 sandbox, so template injection runs code",
    matches: (finding, context) => finding.kind === "chat-template" && finding.risk === "dangerous" && inGguf(finding, context),
  },
  {
    id: "CVE-2025-1550", component: "keras", fixedIn: "3.9.0",
    summary: "a .keras archive's config.json can name arbitrary Python modules and functions that load_model calls even with safe_mode=True",
    matches: (finding, context) => finding.kind === "keras-object" && finding.risk === "dangerous" && finding.name !== "__lambda__" && (context.format === "keras" || /\.keras$/i.test(context.path)),
  },
];

/** The CVE ids a finding triggers, in table order. */
export function cveTags(finding: CveSubject, context: CveContext): string[] {
  return CVE_RULES.filter(rule => rule.matches(finding, context)).map(rule => rule.id);
}

export function cveRule(id: string): CveRule | undefined {
  return CVE_RULES.find(rule => rule.id === id);
}
