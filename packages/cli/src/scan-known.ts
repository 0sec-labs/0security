/**
 * The inputs of a second-opinion scan (`--known`) and of a pre-pass-only tier: other tools' SARIF, read as data, and
 * scanner leads turned into findings that say no model reviewed them.
 */
import { z } from "zod";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { MAX_KNOWN_LISTED, locationLabel, parseSarif, type Finding, type ImportedFinding, type KnownItem } from "@0/engine/shared";
import { UsageError } from "./commands/output.js";

const MAX_KNOWN_FILE_BYTES = 20 * 1024 * 1024;
const MAX_KNOWN_ITEMS = 20_000;

export interface KnownSet { items: ImportedFinding[]; tools: string[]; files: string[] }

/** The items in the SARIF files named with --known. Paths are made relative to the scanned folder; an item outside it keeps no location. */
export function loadKnown(files: readonly string[], roots: readonly string[], { engineOnly = false } = {}): KnownSet {
  const items: ImportedFinding[] = [];
  const tools = new Set<string>();
  const used: string[] = [];
  for (const raw of files) {
    const path = resolve(raw);
    let size: number;
    try { if (!statSync(path).isFile()) throw new Error("not a file"); size = statSync(path).size; }
    catch { throw new UsageError(`--known ${raw} is not a file.`); }
    if (size > MAX_KNOWN_FILE_BYTES) throw new UsageError(`--known ${raw} is ${size} bytes; the limit is ${MAX_KNOWN_FILE_BYTES}.`);
    try {
      const parsed = parseSarif(readFileSync(path, "utf8"), { roots });
      items.push(...(engineOnly ? parsed.findings : parsed.findings.map(item => withoutFolderPrefix(item, roots))));
      for (const tool of parsed.tools) tools.add(tool);
    } catch (error) { throw new UsageError(`--known ${raw}: ${error instanceof Error ? error.message : String(error)}`); }
    used.push(path);
  }
  if (items.length > MAX_KNOWN_ITEMS) throw new UsageError(`--known files hold ${items.length} items; the limit is ${MAX_KNOWN_ITEMS}.`);
  return { items, tools: [...tools], files: used };
}

/**
 * A report written by 0 names files as `<scanned folder name>/<path>`. When that is how an item is written and the file
 * is not there but the shorter path is, use the shorter path, so 0's own earlier SARIF matches the same scan.
 */
export function withoutFolderPrefix<T extends { path?: string | undefined }>(item: T, roots: readonly string[]): T {
  const path = item.path;
  if (!path) return item;
  for (const root of roots) {
    const prefix = `${basename(root)}/`;
    if (!path.startsWith(prefix) || existsSync(join(root, path))) continue;
    const shorter = path.slice(prefix.length);
    if (shorter && existsSync(join(root, shorter))) return { ...item, path: shorter };
  }
  return item;
}

/** The known items that sit in these files (a batch lists only its own), keeping those without a location out of it. */
export function knownIn(items: readonly KnownItem[], files: ReadonlySet<string>): KnownItem[] {
  return items.filter(item => item.path !== undefined && files.has(item.path));
}

/** Bind the advisory and reporting fields, without retaining the source SARIF. */
export function knownReviewSettings(known: KnownSet, onlyNew: boolean) {
  return {
    tools: known.tools, onlyNew,
    items: known.items.map(({ tool, ruleId, title, category, path, startLine, endLine }) => ({ tool, ruleId, title, category, path, startLine, endLine })),
  };
}

export const SOURCE_KNOWN_CAPABILITY = "source-review-known-v1";
export const boundedKnownSchema = z.array(z.object({
  tool: z.string().max(100), ruleId: z.string().max(160), title: z.string().max(200), category: z.string().max(100),
  path: z.string().min(1).max(256).optional(), startLine: z.number().int().positive().safe().optional(),
  endLine: z.number().int().positive().safe().optional(),
}).strict()).max(MAX_KNOWN_LISTED);

/** Send only the fields used by the bounded advisory prompt. The report still uses the original local set. */
export function boundedKnownHints(items: readonly KnownItem[]): z.infer<typeof boundedKnownSchema> {
  return items.slice(0, MAX_KNOWN_LISTED).map(({ tool, ruleId, title, category, path, startLine, endLine }) => ({
    tool: tool.slice(0, 100), ruleId: ruleId.slice(0, 160), title: title.slice(0, 200), category: category.slice(0, 100),
    ...(path && path.length <= 256 ? { path, startLine, endLine } : {}),
  }));
}

export const PREPASS_ONLY_LABEL = "Pre-pass only, not reviewed by a model.";

/**
 * Scanner leads as findings, for a tier that runs the pattern scanners only. The same shape `0 findings import` stores for a
 * SARIF log, with the label on the description and in the evidence so no format can show one without it.
 */
export function leadsToFindings(leads: readonly ImportedFinding[], now: Date): Finding[] {
  const seen = new Set<string>();
  return leads.map((item, index) => {
    let key = item.fingerprint.replace(/^sarif:/, "");
    if (seen.has(key)) key = `${key}-${index}`;
    seen.add(key);
    const id = `prepass-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
    const where = locationLabel(item);
    return {
      id, fingerprint: `${id}`, templateId: `${item.tool}/${item.ruleId}`, title: item.title,
      description: `${PREPASS_ONLY_LABEL} ${item.description}`.trim(), category: item.category, severity: item.severity, tool: item.tool,
      evidence: { request: where, response: item.snippet ?? item.evidence ?? "", analysis: `${PREPASS_ONLY_LABEL} Reported by ${item.tool}${item.toolVersion ? ` ${item.toolVersion}` : ""}; the pattern may be wrong.${item.cwe.length ? ` ${item.cwe.join(", ")}.` : ""}` },
      ...(item.path && item.startLine ? { reviewAnnotation: { path: item.path, startLine: item.startLine, ...(item.endLine && item.endLine >= item.startLine ? { endLine: item.endLine } : {}) } } : {}),
      timestamp: now.getTime(), status: "discovered", triageStatus: "new", workflowStatus: "backlog",
    } as Finding;
  });
}
