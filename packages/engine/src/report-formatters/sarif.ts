import { businessContextLabel } from "../shared/business-context.js";
import { executedPocFor, executedPocLine, attackerImpactSentence, describeAttackerImpact, compareFindingsByBusinessContext, findingTotals, reproductionFor, reproductionLine, proofLine } from "../shared/index.js";
import type { PocStep, ScanReport, Finding, Severity } from "../shared/index.js";
import { VERSION } from "../shared/index.js";

/** Repo-relative artifact URIs point at this base; the run declares it as `./` so absolute scan paths never leak. */
const SRCROOT = "%SRCROOT%";
type ArtifactLocation = { uri: string; uriBaseId: typeof SRCROOT };
const artifactLocation = (uri: string): ArtifactLocation => ({ uri, uriBaseId: SRCROOT });

interface SarifResult {
  ruleId: string;
  level: "error" | "warning" | "note";
  message: { text: string };
  locations?: Array<{
    physicalLocation: {
      artifactLocation: ArtifactLocation;
      region?: { startLine: number; endLine?: number };
    };
  }>;
  fingerprints: Record<string, string>;
  partialFingerprints?: Record<string, string>;
  codeFlows?: Array<{
    threadFlows: Array<{
      locations: Array<{
        location: {
          message: { text: string };
          properties?: Record<string, unknown>;
        };
      }>;
    }>;
  }>;
  /** SARIF 2.1.0 section 3.27.23: an accepted risk or a dismissal recorded outside the code. */
  /** SARIF 2.1.0 section 3.27.30: a proposed change, described in words and as a replacement of the cited lines. */
  fixes?: Array<{ description: { text: string }; artifactChanges: Array<{ artifactLocation: ArtifactLocation; replacements: Array<{ deletedRegion: { startLine: number; endLine?: number }; insertedContent: { text: string } }> }> }>;
  suppressions?: Array<{ kind: "external"; status: "accepted"; justification?: string; properties?: Record<string, unknown> }>;
  properties?: Record<string, unknown>;
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
  properties?: Record<string, unknown>;
}

function severityToLevel(severity: Severity): "error" | "warning" | "note" {
  switch (severity) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    case "low":
    case "info":
      return "note";
  }
}

/** The rule a result is filed under: the template, else the category, never empty (every result needs a rule id). */
function ruleIdOf(finding: Finding): string { return finding.templateId || finding.category || "finding"; }

function stableFingerprint(finding: Finding, target: string): string {
  // A location key ("loc:...") already says where the flaw is and is the same on every machine and every run; the title,
  // which a model words differently each time, and the target would only make the alert look new.
  if (finding.fingerprint?.startsWith("loc:")) return finding.fingerprint;
  return [
    finding.fingerprint,
    finding.templateId,
    finding.category,
    finding.title,
    // An absolute target is the scan's own folder: it would make the key differ per machine.
    /^(?:[A-Za-z]:)?[\\/]/.test(target) ? undefined : target,
  ].filter(Boolean).join("|");
}

function actionSummary(step: PocStep): Record<string, unknown> {
  switch (step.action.type) {
    case "shell":
      return { type: "shell", command: step.action.cmd, cwd: step.action.cwd };
    case "http":
      return {
        type: "http",
        method: step.action.method,
        url: step.action.url,
        headers: step.action.headers,
      };
    case "docker":
      return { type: "docker", image: step.action.image, args: step.action.args };
    case "note":
      return { type: "note" };
  }
}

function pocStepsToCodeFlows(
  pocSteps: PocStep[] | undefined,
): SarifResult["codeFlows"] {
  if (!pocSteps || pocSteps.length === 0) return undefined;
  return [
    {
      threadFlows: [
        {
          locations: pocSteps.map((step) => ({
            location: {
              message: { text: `${step.kind}: ${step.summary}` },
              properties: {
                stepId: step.id,
                kind: step.kind,
                action: actionSummary(step),
                expect: step.expect,
              },
            },
          })),
        },
      ],
    },
  ];
}

/** The most a line number may be: larger values are a model's mistake and a consumer rejects them. */
export const MAX_SARIF_LINE = 10_000_000;
const URL_SCHEME = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:file|https?|ftp|ssh|git|data|javascript|mailto):)/i;
const cleanSegments = (path: string): string => path.split("/").filter(part => part !== "" && part !== ".").join("/");

/**
 * The URI of a reviewed file: a path relative to the repository, with forward slashes. Never an absolute path, a
 * `file:` URL or the scan's working folder, so the same finding has the same location on every machine and a consumer
 * can match it to the checkout. Only a `repo:<folder>` target (the reviewed folder inside the repository) adds a prefix,
 * and a path that already starts with that folder is not prefixed twice. Undefined when the path cannot be placed.
 */
function annotationUri(annotationPath: string, target: string): string | undefined {
  const encoded = (value: string) => value.split("/").map(part => encodeURIComponent(part)).join("/");
  // A path under the folder that was scanned is made relative to it; any other absolute path or URL is dropped.
  const root = (target.startsWith("repo:") ? target.slice(5) : target).replace(/\\/g, "/").replace(/^file:\/\//i, "").replace(/\/+$/, "");
  let path = annotationPath.replace(/\\/g, "/");
  const inside = (candidate: string) => root !== "" && candidate.toLowerCase().startsWith(`${root.toLowerCase()}/`);
  if (/^(?:[A-Za-z]:)?\//.test(path) && inside(path)) path = path.slice(root.length + 1);
  path = cleanSegments(path);
  if (!path || annotationPath.startsWith("/") && path === cleanSegments(annotationPath.replace(/\\/g, "/")) || /^[A-Za-z]:(?:\/|$)/.test(path) || annotationPath.replace(/\\/g, "/").startsWith("//") || path.split("/").includes("..") || URL_SCHEME.test(path) || /[\u0000-\u001f]/.test(path)) return undefined;
  if (!target.startsWith("repo:")) return encoded(path);
  const prefix = cleanSegments(target.slice(5).replace(/\\/g, "/"));
  if (prefix === "") return encoded(path);
  // `repo:../x` cannot place a file inside the repository: say nothing rather than mis-place it. An absolute prefix is the
  // checkout's location on one machine, not part of a repository path.
  if (prefix.split("/").includes("..")) return undefined;
  if (target.slice(5).replace(/\\/g, "/").startsWith("/") || /^[A-Za-z]:/.test(prefix) || URL_SCHEME.test(prefix)) return encoded(path);
  return encoded(path === prefix || path.startsWith(`${prefix}/`) ? path : `${prefix}/${path}`);
}

/** Where a finding is, or nothing when it cites no usable file: the caller decides what an unplaced result becomes. */
function findingLocation(finding: Finding, target: string): NonNullable<SarifResult["locations"]>[number]["physicalLocation"] | undefined {
  const annotation = finding.reviewAnnotation;
  if (typeof annotation?.path !== "string" || !annotation.path) return undefined;
  const { path, startLine, endLine } = annotation;
  const uri = annotationUri(path, target);
  if (!uri) return undefined;
  // A persisted annotation can carry a bad line. SARIF lines start at 1 and a consumer rejects huge ones, so keep only the file then.
  if (!Number.isInteger(startLine) || startLine < 1 || startLine > MAX_SARIF_LINE) return { artifactLocation: artifactLocation(uri) };
  const end = endLine !== undefined && Number.isInteger(endLine) && endLine >= startLine && endLine <= MAX_SARIF_LINE ? { endLine } : {};
  return { artifactLocation: artifactLocation(uri), region: { startLine, ...end } };
}

/** How SARIF is written; `0 scan` and `0 findings export` pass these from their flags. */
export interface SarifOptions {
  /**
   * A finding with no usable file. `skip` leaves it out of SARIF and counts it in the run properties (what `0 scan` and
   * `0 findings export` do by default, because GitHub code scanning needs a location); `repo-root` anchors it at a
   * placeholder file, marked synthetic; `keep` (the default of this function, for findings that are not about source
   * files, such as a red-team run) writes it without a locations array.
   */
  unlocated?: "skip" | "repo-root" | "keep";
  /** The placeholder file for `repo-root` findings and for review checks (default README.md). */
  anchorPath?: string;
}

/** Line 1 of the placeholder file. `repo-root` findings and review checks share it, because neither cites a source file. */
function placeholderLocation(options: SarifOptions): { artifactLocation: ArtifactLocation; region: { startLine: 1 } } {
  return { artifactLocation: artifactLocation(options.anchorPath ?? "README.md"), region: { startLine: 1 } };
}

/** The finding's description, else its title: a result needs a message. Findings it absorbed are named, so none disappears silently. */
function messageOf(finding: Finding): string {
  const also = finding.mergedFrom?.length ? `Also reported as: ${finding.mergedFrom.map(item => `${item.title} (${item.id})`).join("; ")}` : "";
  const text = [finding.description.trim() || finding.title, businessContextLabel(finding.businessContext), attackerImpactSentence(finding) ? `${describeAttackerImpact(finding)?.label ?? "What an attacker can do"}: ${attackerImpactSentence(finding)}` : "", also].filter(Boolean).join("\n\n");
  return text;
}

function findingToResult(finding: Finding, target: string, suppressOutOfScope = false, options: SarifOptions = {}): SarifResult | undefined {
  let place: ReturnType<typeof findingLocation> = findingLocation(finding, target);
  let synthetic = false;
  if (!place) {
    if (options.unlocated === "skip") return undefined;
    if (options.unlocated === "repo-root") {
      place = placeholderLocation(options);
      synthetic = true;
    }
  }
  const fingerprint = stableFingerprint(finding, target);
  const result: SarifResult = {
    ruleId: ruleIdOf(finding),
    level: severityToLevel(finding.severity),
    message: { text: messageOf(finding) },
    ...(place ? { locations: [{ physicalLocation: place }] } : {}),
    // The same key twice: `fingerprints` for a consumer that reads it, `partialFingerprints` for code scanning.
    fingerprints: { "0/finding/v1": fingerprint },
    partialFingerprints: {
      primary: fingerprint,
    },
  };

  const codeFlows = pocStepsToCodeFlows(finding.pocSteps);
  if (codeFlows) result.codeFlows = codeFlows;

  if (finding.status === "false-positive" && (!finding.triageStatus || finding.triageStatus === "new")) {
    result.suppressions = [{ kind: "external", status: "accepted", justification: finding.triageNote ?? "Marked false positive", properties: { status: "false-positive" } }];
  }
  if (finding.triageStatus === "accepted" || finding.triageStatus === "suppressed") {
    result.suppressions = [{
      kind: "external", status: "accepted",
      ...(finding.triageNote ? { justification: finding.triageNote } : {}),
      properties: { triage: finding.triageStatus, ...(finding.triageExpiresAt ? { expiresAt: finding.triageExpiresAt } : {}), ...(finding.triageApprover ? { approver: finding.triageApprover } : {}) },
    }];
  }

  if (finding.scope && finding.scope !== undefined) {
    // Suppressions are opt-in (`--scope-sarif suppress`): GitHub code scanning dismisses a suppressed result.
    if (suppressOutOfScope && finding.scope === "out-of-scope" && !result.suppressions) {
      result.suppressions = [{ kind: "external", status: "accepted", justification: `Outside declared scope: ${finding.scopeReason ?? "no reason given"}`, properties: { scope: finding.scope, ...(finding.scopeSource ? { scopeSource: finding.scopeSource } : {}) } }];
    }
  }

  const fixExplanation = finding.reviewAnnotation?.fixExplanation;
  const replacement = finding.reviewAnnotation?.suggestion;
  if (fixExplanation && replacement) {
    // A SARIF fix needs a concrete change; the explanation alone goes in the result properties below.
    if (place?.region) {
      result.fixes = [{ description: { text: fixExplanation }, artifactChanges: [{ artifactLocation: place.artifactLocation, replacements: [{ deletedRegion: place.region, insertedContent: { text: replacement.endsWith("\n") ? replacement : `${replacement}\n` } }] }] }];
    }
  }

  result.properties = {
    findingId: finding.id,
    category: finding.category,
    severity: finding.severity,
    status: finding.status,
    evidence: finding.evidence,
  };
  if (synthetic) result.properties["syntheticLocation"] = true;
  if (finding.mergedFrom?.length) { result.properties["mergedFindingIds"] = finding.mergedFrom.map(item => item.id); result.properties["mergedFrom"] = finding.mergedFrom; }
  if (finding.foundInScans?.length) {
    result.properties["foundInScans"] = finding.foundInScans;
    if (finding.scansTotal !== undefined) result.properties["scansTotal"] = finding.scansTotal;
    if (finding.rescanStatus) result.properties["rescanStatus"] = finding.rescanStatus;
  }
  if (finding.scope) result.properties["scope"] = finding.scope;
  if (finding.scopeReason) result.properties["scopeReason"] = finding.scopeReason;
  if (finding.scopeSource) result.properties["scopeSource"] = finding.scopeSource;
  if (fixExplanation) result.properties["fixExplanation"] = fixExplanation;
  if (finding.ruleSource) result.properties["ruleSource"] = finding.ruleSource;
  if (finding.knownStatus) result.properties["knownStatus"] = finding.knownStatus;
  if (finding.knownBy) result.properties["knownBy"] = finding.knownBy;
  if (finding.confirmedIndependently) result.properties["confirmedIndependently"] = true;
  if (finding.businessContext) result.properties["businessContext"] = finding.businessContext;
  if (finding.impactAssessment) result.properties["impactAssessment"] = finding.impactAssessment;
  if (finding.cvssScore !== undefined) result.properties["cvssScore"] = finding.cvssScore;
  if (finding.cvssVector) result.properties["cvssVector"] = finding.cvssVector;
  if (finding.confidence !== undefined) result.properties["confidence"] = finding.confidence;
  if (finding.publishability) result.properties["publishability"] = finding.publishability;
  if (finding.noveltyVerdict) result.properties["noveltyVerdict"] = finding.noveltyVerdict;
  if (finding.dedupRefs) result.properties["dedupRefs"] = finding.dedupRefs;
  if (finding.advisoryMatches) result.properties["advisoryMatches"] = finding.advisoryMatches;
  if (finding.verification_result) result.properties["verificationResult"] = finding.verification_result;
  const reproduction = reproductionFor(finding, finding.reproduction);
  if (reproduction) {
    result.properties["reproduction"] = {
      ...(reproduction.proof ? { proof: reproduction.proof, proofLabel: proofLine(reproduction.proof) } : {}),
      ...(reproduction.result ? { result: reproduction.result, resultLabel: reproductionLine(reproduction.result) } : {}),
    };
  }
  const executedPoc = executedPocFor(finding, finding.executedPoc);
  // The stored record in full (so a reader can parse it with the same rules), plus the sentence. A derived "not attempted" record has no times and stays short.
  if (executedPoc) result.properties["executedPoc"] = {
    outcome: executedPoc.outcome, reason: executedPoc.reason, label: executedPocLine(executedPoc),
    ...(executedPoc.startedAt ? { schemaVersion: executedPoc.schemaVersion, harness: executedPoc.harness, stepIds: executedPoc.stepIds, startedAt: executedPoc.startedAt, finishedAt: executedPoc.finishedAt } : {}),
    ...(executedPoc.run ? { run: executedPoc.run } : {}),
  };
  if (finding.rootCause) result.properties["rootCause"] = finding.rootCause;
  if (finding.variantOf) result.properties["variantOf"] = finding.variantOf;
  if (finding.inlineValidation) result.properties["inlineValidation"] = finding.inlineValidation;
  if (finding.supplyChain) result.properties["supplyChain"] = finding.supplyChain;
  if (finding.kernelExploit) result.properties["kernelExploit"] = finding.kernelExploit;
  if (finding.semanticDedupe) result.properties["semanticDedupe"] = finding.semanticDedupe;
  if (finding.findingRank !== undefined) result.properties["findingRank"] = finding.findingRank;

  return result;
}

function findingToRule(finding: Finding): SarifRule {
  return {
    id: ruleIdOf(finding),
    name: finding.title,
    shortDescription: { text: finding.title },
    defaultConfiguration: { level: severityToLevel(finding.severity) },
    properties: {
      category: finding.category,
      severity: finding.severity,
    },
  };
}

export function formatSarif(report: ScanReport, options: SarifOptions = {}): string {
  const results = [...report.findings].sort(compareFindingsByBusinessContext).map(f => findingToResult(f, report.target, report.scopeInfo?.sarifSuppress === true, options));
  const unlocated = results.filter(result => result === undefined).length;
  // Deduplicate rules by templateId
  const rulesMap = new Map<string, SarifRule>();
  for (const finding of report.findings) {
    if (!rulesMap.has(ruleIdOf(finding))) {
      rulesMap.set(ruleIdOf(finding), findingToRule(finding));
    }
  }

  for (const check of report.reviewChecks ?? []) {
    rulesMap.set(`review-check/${check.id}`, {
      id: `review-check/${check.id}`, name: check.name,
      shortDescription: { text: check.name },
      defaultConfiguration: { level: "note" },
      properties: { advisory: true },
    });
  }
  const sarif = {
    $schema: "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json",
    version: "2.1.0" as const,
    runs: [
      {
        tool: {
          driver: {
            name: "0",
            version: VERSION,
            informationUri: "https://github.com/0sec-labs/0security",
            rules: Array.from(rulesMap.values()),
          },
        },
        originalUriBaseIds: { [SRCROOT]: { uri: "./" } },
        results: [
          ...results.filter((result): result is SarifResult => result !== undefined),
          ...(report.reviewChecks ?? []).map(check => ({
            ruleId: `review-check/${check.id}`,
            kind: check.status === "pass" ? "pass" : check.status === "issue" ? "fail" : "open",
            level: "note",
            message: { text: `${check.name}: ${check.reason}${check.fix ? `\nSuggested fix: ${check.fix}` : ""}` },
            locations: [{ physicalLocation: placeholderLocation(options) }],
            properties: { advisory: true, reviewCheck: check, syntheticLocation: true },
          })),
        ],
        invocations: [
          {
            executionSuccessful: report.executionSuccessful !== false,
            startTimeUtc: report.startedAt,
            endTimeUtc: report.completedAt,
          },
        ],
        // What a batched scan reviewed; complete is false when entry points were not reached.
        // The tier map's decision and the known set of a second-opinion scan.
        ...({ properties: { totals: report.totals ?? findingTotals(report.findings), ...(unlocated ? { unlocatedFindings: unlocated } : {}), ...(report.scanStatus ? { status: report.scanStatus } : {}), ...(report.scanFailure ? { failure: report.scanFailure } : {}), ...(report.coverage ? { coverage: report.coverage } : {}), ...(report.fileCoverage ? { fileCoverage: report.fileCoverage } : {}), ...(report.children ? { children: report.children } : {}), ...(report.tier ? { tier: report.tier } : {}), ...(report.known ? { known: report.known } : {}), ...(report.scopeInfo ? { scope: { source: report.scopeInfo.source, outOfScopeFindings: report.findings.filter(f => f.scope === "out-of-scope").length } } : {}), ...(report.warnings?.length ? { warnings: report.warnings.map(warning => warning.message) } : {}) } }),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
