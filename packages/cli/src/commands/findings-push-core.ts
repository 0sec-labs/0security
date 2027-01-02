/**
 * The pure half of `0 findings push`: read a SARIF log or scan JSON, collapse duplicates by a stable key, cut the findings into
 * request bodies under the ingest limits, derive the labels from git and the CI environment, and build the coverage record.
 * The file is untrusted data: it is parsed as JSON and never executed, and only counts and validated labels leave this module.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { FINDINGS_REPO_PATTERN, repoFromRemote } from "./findings-server-upload.js";

/** A problem with the input or the configuration of a push. It does not fail a build unless `--strict` is set. */
export class PushConfigError extends Error {}

export interface IngestSizeLimits { maxBytes: number; maxFindings: number }
export interface PushLabels { repo: string; source: string; ref?: string; commit?: string }
export interface ScannerInfo { name: string; version?: string }
export interface Item { key: string; rank: number; value: Record<string, unknown>; run: number }

export interface CoverageRecord {
  schema: 1;
  repo: string;
  source: string;
  ref?: string;
  commit?: string;
  /** When the scan finished: the scan's own timestamp, so a re-push of the same file carries the same record. */
  scannedAt: string;
  tool: { name: "0security"; version: string };
  scanners: ScannerInfo[];
  scope: { kind: string; target?: string; declared?: boolean };
  status?: string;
  findings: { total: number; outOfScope: number };
}

export interface ParsedInput {
  format: "sarif" | "findings-json";
  items: Item[];
  /** Findings dropped because another carried the same stable key. */
  duplicates: number;
  outOfScope: number;
  scanners: ScannerInfo[];
  /** Fields of the scan report used for the coverage record. */
  report: { completedAt?: string; startedAt?: string; status?: string; target?: string; declaredScope: boolean; partialPr?: boolean };
  /** The body for these items, with `coverage` attached. */
  build(items: readonly Item[], coverage: CoverageRecord): string;
}

const RANKS: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1, error: 4, warning: 3, note: 2, none: 1 };
const rankOf = (value: unknown): number => (typeof value === "string" ? RANKS[value.toLowerCase()] ?? 0 : 0);
const sha = (...parts: unknown[]): string => createHash("sha256").update(parts.map(part => String(part ?? "")).join("\u0000")).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isPartialPr = (receipt: unknown): boolean => isRecord(receipt) && receipt.runner === "pi" && receipt.partialPr === true;
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** A stable key for one finding of scan JSON: the scan's location hash, else category plus place, else category plus title. */
function jsonKey(finding: Record<string, unknown>): string {
  const category = text(finding.category) ?? "";
  const fingerprint = text(finding.fingerprint);
  if (fingerprint) return `fp:${sha(category, fingerprint)}`;
  const location = isRecord(finding.location) ? finding.location : undefined;
  if (location && text(location.path)) return `loc:${sha(category, location.path, location.startLine)}`;
  return `title:${sha(category, finding.title)}`;
}

/**
 * A stable key for one SARIF result: the rule and the tool's own fingerprints, plus the place, else the message. Fingerprints alone do
 * not tell results apart: Semgrep without a login writes "requires login" on every one, and Gitleaks writes the commit and its author.
 */
function sarifKey(result: Record<string, unknown>): string {
  const rule = text(result.ruleId) ?? "";
  const fingerprints = [result.partialFingerprints, result.fingerprints].find(isRecord) ?? {};
  const own = JSON.stringify(Object.keys(fingerprints).sort().map(name => [name, text(fingerprints[name])]));
  const first = Array.isArray(result.locations) && isRecord(result.locations[0]) ? result.locations[0] : undefined;
  const physical = first && isRecord(first.physicalLocation) ? first.physicalLocation : undefined;
  const uri = physical && isRecord(physical.artifactLocation) ? text(physical.artifactLocation.uri) : undefined;
  const region = physical && isRecord(physical.region) ? physical.region : undefined;
  if (uri) return `loc:${sha(rule, own, uri, region?.startLine, region?.startColumn)}`;
  const message = isRecord(result.message) ? text(result.message.text) : undefined;
  return `msg:${sha(rule, own, message)}`;
}

function collapse(items: Item[]): { items: Item[]; duplicates: number } {
  const byKey = new Map<string, Item>();
  for (const item of items) {
    const seen = byKey.get(item.key);
    if (!seen || item.rank > seen.rank) byKey.set(item.key, item);
  }
  // Sorted by key, so the same input always yields the same batches and the same bodies.
  return { items: [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), duplicates: items.length - byKey.size };
}

export function parseInput(raw: string, options: { includeOutOfScope?: boolean } = {}): ParsedInput {
  let document: unknown;
  try { document = JSON.parse(raw); } catch { throw new PushConfigError("The file is not JSON. Give it a SARIF 2.1.0 log or `0security scan --format json` output."); }
  if (!isRecord(document)) throw new PushConfigError("The file is not a SARIF log or scan JSON.");
  const root = document;
  let outOfScope = 0;

  if (Array.isArray(root.runs)) {
    const runs = root.runs.filter(isRecord);
    const scanners: ScannerInfo[] = [];
    const all: Item[] = [];
    runs.forEach((run, index) => {
      const driver = isRecord(run.tool) && isRecord(run.tool.driver) ? run.tool.driver : {};
      const name = text(driver.name);
      if (name) scanners.push({ name: name.slice(0, 100), ...(text(driver.semanticVersion ?? driver.version) ? { version: String(text(driver.semanticVersion ?? driver.version)).slice(0, 50) } : {}) });
      for (const result of Array.isArray(run.results) ? run.results : []) {
        if (!isRecord(result)) continue;
        if (!options.includeOutOfScope && isRecord(result.properties) && result.properties.scope === "out-of-scope") { outOfScope++; continue; }
        all.push({ key: sarifKey(result), rank: rankOf(result.level), value: result, run: index });
      }
    });
    const { items, duplicates } = collapse(all);
    return {
      format: "sarif", items, duplicates, outOfScope, scanners, report: { declaredScope: false, partialPr: runs.some(run => isRecord(run.properties) && isPartialPr(run.properties.sourceReview)) },
      build(chosen, coverage) {
        const outRuns = runs.map((run, index) => ({ ...run, results: chosen.filter(item => item.run === index).map(item => item.value) }));
        const kept = chosen.length ? outRuns.filter(run => (run.results as unknown[]).length) : outRuns;
        const properties = { ...(isRecord(root.properties) ? root.properties : {}), zeroCoverage: coverage };
        return JSON.stringify({ ...root, runs: kept, properties });
      },
    };
  }

  if (Array.isArray(root.findings)) {
    const all: Item[] = [];
    for (const finding of root.findings) {
      if (!isRecord(finding)) continue;
      if (!options.includeOutOfScope && finding.scope === "out-of-scope") { outOfScope++; continue; }
      all.push({ key: jsonKey(finding), rank: rankOf(finding.severity), value: finding, run: 0 });
    }
    const { items, duplicates } = collapse(all);
    const sources = [...new Set(all.map(item => text(item.value.ruleSource)).filter((name): name is string => !!name))].sort();
    const { findings: _drop, counts: _counts, ...rest } = root;
    return {
      format: "findings-json", items, duplicates, outOfScope, scanners: sources.map(name => ({ name: name.slice(0, 100) })),
      report: { ...(text(root.completedAt) ? { completedAt: text(root.completedAt)! } : {}), ...(text(root.startedAt) ? { startedAt: text(root.startedAt)! } : {}), ...(text(root.status) ? { status: text(root.status)! } : {}), ...(text(root.target) ? { target: text(root.target)! } : {}), declaredScope: isRecord(root.scope), partialPr: isPartialPr(root.sourceReview) },
      build: (chosen, coverage) => JSON.stringify({ ...rest, coverage, findings: chosen.map(item => item.value) }),
    };
  }
  throw new PushConfigError("The file has neither SARIF `runs` nor scan JSON `findings`.");
}

export interface Batch { items: Item[]; body: string }
export interface BatchPlan { batches: Batch[]; /** Findings too big to fit one request by themselves; they are left out. */ oversized: number }

/** Cut the items into bodies of at most `maxFindings` findings and `maxBytes` bytes. The empty input still makes one body (a coverage record). */
export function planBatches(parsed: ParsedInput, coverage: CoverageRecord, limits: IngestSizeLimits): BatchPlan {
  const base = Buffer.byteLength(parsed.build([], coverage));
  // The shell of a SARIF run is repeated in every body that carries one of its results, so budget for all of them.
  const room = limits.maxBytes - base - 16;
  if (room < limits.maxBytes / 2) throw new PushConfigError("The report's own metadata is too large to send within the server's request limit.");
  const batches: Batch[] = [];
  let current: Item[] = [];
  let used = 0;
  let oversized = 0;
  const flush = (): void => { if (current.length) batches.push({ items: current, body: parsed.build(current, coverage) }); current = []; used = 0; };
  for (const item of parsed.items) {
    const size = Buffer.byteLength(JSON.stringify(item.value)) + 1;
    if (size > room) { oversized++; continue; }
    if (current.length >= limits.maxFindings || used + size > room) flush();
    current.push(item);
    used += size;
  }
  flush();
  if (!batches.length) batches.push({ items: [], body: parsed.build([], coverage) });
  return { batches, oversized };
}

/** Halve a batch the server called too large. Undefined when it is a single finding. */
export function splitBatch(batch: Batch, parsed: ParsedInput, coverage: CoverageRecord): [Batch, Batch] | undefined {
  if (batch.items.length < 2) return undefined;
  const middle = Math.ceil(batch.items.length / 2);
  return [batch.items.slice(0, middle), batch.items.slice(middle)].map(items => ({ items, body: parsed.build(items, coverage) })) as [Batch, Batch];
}

export function digestOf(repo: string, source: string, body: string): string {
  return sha(repo, source, body);
}

const REF = /^[A-Za-z0-9._/@+-]{1,200}$/;
const SOURCE = /^[A-Za-z0-9._:-]{1,100}$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export interface LabelFlags { repo?: string; source?: string; ref?: string; commit?: string }

/** The ci system the job runs in, from its own environment variables. */
export function detectCi(env: Record<string, string | undefined>): string | undefined {
  if (env.GITHUB_ACTIONS) return "github-actions";
  if (env.GITLAB_CI) return "gitlab-ci";
  if (env.BITBUCKET_BUILD_NUMBER) return "bitbucket-pipelines";
  if (env.TF_BUILD) return "azure-pipelines";
  if (env.JENKINS_URL) return "jenkins";
  return undefined;
}

/** repo, source, ref and commit: flags first, then the CI variables, then git. A value that is not shaped like its label is dropped (ref, commit) or refused (repo, source). */
export async function resolveLabels(flags: LabelFlags, env: Record<string, string | undefined>, git: (args: string[]) => Promise<string>, hostname: string): Promise<PushLabels> {
  const gitOut = async (args: string[]): Promise<string> => (await git(args).catch(() => "")).trim();
  const bitbucketRepo = env.BITBUCKET_WORKSPACE && env.BITBUCKET_REPO_SLUG ? `${env.BITBUCKET_WORKSPACE}/${env.BITBUCKET_REPO_SLUG}` : undefined;
  const azureRepo = env.SYSTEM_TEAMPROJECT && env.BUILD_REPOSITORY_NAME ? `${env.SYSTEM_TEAMPROJECT}/${env.BUILD_REPOSITORY_NAME}` : undefined;
  const repo = flags.repo || env.ZERO_FINDINGS_REPO || env.GITHUB_REPOSITORY || env.CI_PROJECT_PATH || bitbucketRepo || azureRepo
    || repoFromRemote(env.GIT_URL ?? "") || repoFromRemote(await gitOut(["remote", "get-url", "origin"]));
  if (!repo || !FINDINGS_REPO_PATTERN.test(repo)) throw new PushConfigError("Name the repository with --repo owner/name (or run this inside its clone).");
  const ci = detectCi(env);
  const source = flags.source || env.ZERO_FINDINGS_SOURCE || ci || `local-${hostname.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60) || "machine"}`;
  if (!SOURCE.test(source)) throw new PushConfigError("--source may hold letters, digits and . _ : - only, up to 100 characters.");
  const commit = (flags.commit || env.GITHUB_SHA || env.CI_COMMIT_SHA || env.BITBUCKET_COMMIT || env.BUILD_SOURCEVERSION || env.GIT_COMMIT || await gitOut(["rev-parse", "HEAD"])).trim();
  let ref = (flags.ref || env.GITHUB_REF || env.CI_COMMIT_REF_NAME || env.BITBUCKET_BRANCH || env.BUILD_SOURCEBRANCH || env.BRANCH_NAME || "").trim();
  if (!ref) { const branch = await gitOut(["rev-parse", "--abbrev-ref", "HEAD"]); ref = branch !== "HEAD" ? branch : ""; }
  return { repo, source, ...(SHA_PATTERN.test(commit) ? { commit } : {}), ...(REF.test(ref) ? { ref } : {}) };
}

export interface CoverageInput { labels: PushLabels; parsed: ParsedInput; version: string; scanScope?: string; fileTimeIso: string }

export function buildCoverage({ labels, parsed, version, scanScope, fileTimeIso }: CoverageInput): CoverageRecord {
  const stamp = [parsed.report.completedAt, parsed.report.startedAt].map(value => (value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined)).find(Boolean) ?? fileTimeIso;
  // A local path is reduced to its folder name so the record does not carry the runner's directory layout.
  const target = parsed.report.target ? basename(parsed.report.target.replace(/[\\/]+$/, "")).slice(0, 100) || undefined : undefined;
  return {
    schema: 1, repo: labels.repo, source: labels.source,
    ...(labels.ref ? { ref: labels.ref } : {}), ...(labels.commit ? { commit: labels.commit } : {}),
    scannedAt: stamp,
    tool: { name: "0security", version },
    scanners: parsed.scanners,
    scope: { kind: parsed.report.partialPr ? "partial-pr" : scanScope || "unspecified", ...(target ? { target } : {}), ...(parsed.format === "findings-json" ? { declared: parsed.report.declaredScope } : {}) },
    ...(parsed.report.status ? { status: parsed.report.status } : {}),
    findings: { total: parsed.items.length, outOfScope: parsed.outOfScope },
  };
}

/** True when labels read back from a spool file are shaped like labels this module would have produced. */
export function validLabels(value: unknown): value is PushLabels {
  if (!isRecord(value)) return false;
  const { repo, source, ref, commit } = value;
  return typeof repo === "string" && FINDINGS_REPO_PATTERN.test(repo) && typeof source === "string" && SOURCE.test(source)
    && (ref === undefined || (typeof ref === "string" && REF.test(ref))) && (commit === undefined || (typeof commit === "string" && SHA_PATTERN.test(commit)));
}
