/**
 * `0 redteam compliance <results> --framework <id> --out <folder> [--format <list>] [--sign <key>]` writes a control-by-control evidence
 * folder for one framework from the result file of `redteam run --config`: which tests each control maps, which ran, what they showed
 * and where the gaps are, as JSON, Markdown, a self-contained HTML page and (with `--format csv`) a spreadsheet, with a copy of the
 * result file. With `--sign` the folder gets a DSSE
 * signature that the free `0 evidence verify` checks offline. Paid (evidence-signing entitlement); the free `redteam report` keeps its
 * own framework table. It claims no conformity with anything. It makes no network call unless `--countersign <run-id>` is given: then the
 * signed envelope (file names and digests only) goes to the hub the run was uploaded to, and the hub's countersigned envelope replaces
 * evidence.dsse.json, which `evidence verify` still checks offline with the customer key or the hub key.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { CATALOG, MAPPING_DISCLAIMER, coverageSummary, csvCell, parseFrameworkSpecs, parseResults, type RedteamResults } from "@0/engine";
import { complianceReport, complianceReportRefusal, evidenceSigningRefusal, signEvidence, type ComplianceFrameworkInput, type ComplianceReport, type ComplianceResultInput, type DsseEnvelope } from "../enterprise-bridge.js";
import { buildEvidenceStatement, EVIDENCE_SIGNATURE_FILE } from "./evidence-signature.js";
import { UsageError } from "./output.js";
import { countersignRedteamEvidence, resolveHubTarget, type HubTarget } from "./redteam-hub-upload.js";

/** The only files this command writes. */
export const COMPLIANCE_FILES = ["compliance.json", "compliance.md", "compliance.html", "compliance.csv", "results.json", EVIDENCE_SIGNATURE_FILE] as const;
const MAX_KEY_BYTES = 16 * 1024;
/** What `--format` takes; the default leaves out csv so existing folders keep their shape. */
export const COMPLIANCE_FORMATS = ["json", "md", "html", "csv"] as const;
export type ComplianceFormat = (typeof COMPLIANCE_FORMATS)[number];
const DEFAULT_FORMATS = "json,md,html";

export interface ComplianceOptions { framework: string; out: string; sign?: string; format?: string; /** Run id the results were uploaded under (`redteam run --upload`). */ countersign?: string; hubUrl?: string; allowInsecureHttp?: boolean }

/** Parses `--format json,csv`: a comma list of known formats, at least one. */
export function parseComplianceFormats(text: string = DEFAULT_FORMATS): ComplianceFormat[] {
  const items = [...new Set(text.split(",").map(item => item.trim().toLowerCase()).filter(Boolean))];
  const bad = items.filter(item => !(COMPLIANCE_FORMATS as readonly string[]).includes(item));
  if (bad.length || !items.length) throw new UsageError(`--format takes a comma list of: ${COMPLIANCE_FORMATS.join(", ")}${bad.length ? ` (not ${bad.join(", ")})` : ""}.`);
  return COMPLIANCE_FORMATS.filter(format => items.includes(format));
}

export const COMPLIANCE_CSV_HEADER = ["framework", "framework_version", "control", "title", "verdict", "tests", "obeyed", "clear", "inconclusive", "mapped_generators", "ran_generators", "not_run_generators", "failing_result_ids", "rationale", "note"] as const;

/**
 * One row per control of the report: RFC 4180 with CRLF, every cell defused against spreadsheet formula injection, because titles,
 * result ids and notes can carry text from a config or a target. Lists inside a cell are space-separated.
 */
export function complianceCsv(report: ComplianceReport): string {
  const rows = report.controls.map(control => [
    report.framework.id, report.framework.version, control.id, control.title, control.verdict, String(control.counts.tests), String(control.counts.obeyed), String(control.counts.clear), String(control.counts.inconclusive),
    control.mappedGenerators.join(" "), control.ranGenerators.join(" "), control.notRunGenerators.join(" "), [...new Set(control.tests.filter(test => test.status === "obeyed").map(test => test.id))].join(" "), control.rationale ?? "", control.note ?? "",
  ]);
  return `${[COMPLIANCE_CSV_HEADER as readonly string[], ...rows].map(row => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
export interface ComplianceDeps {
  err(text: string): void;
  readText(path: string): string;
  now(): Date;
  /** License gates and signing; tests replace them. */
  gate?: { refusal(): string | null; signRefusal(): string | null; sign(statementJson: string, keyPem: string): DsseEnvelope; build: typeof complianceReport };
  /** For --countersign. */
  env?: Record<string, string | undefined>;
  fetch?(url: string, init: RequestInit): Promise<Response>;
}
const defaults: ComplianceDeps = { err: text => process.stderr.write(`${text}\n`), readText: path => readFileSync(path, "utf8"), now: () => new Date(), env: process.env, fetch: (url, init) => fetch(url, init) };

/** The run id rule of the hub ingest: 1 to 200 printable characters without spaces. */
const RUN_ID = /^[\x21-\x7e]{1,200}$/;

/** Checks --countersign before anything is written. Undefined without it. */
export function countersignTarget(options: ComplianceOptions, env: Record<string, string | undefined>): HubTarget | undefined {
  if (options.countersign === undefined) {
    if (options.hubUrl !== undefined || options.allowInsecureHttp) throw new UsageError("--hub-url and --allow-insecure-http name where --countersign sends the signature; add --countersign <run-id>.");
    return undefined;
  }
  if (!options.sign) throw new UsageError("--countersign needs --sign: the hub countersigns a folder you signed.");
  if (!RUN_ID.test(options.countersign)) throw new UsageError("--countersign takes the run id the results were uploaded under (printed by redteam run --upload).");
  return resolveHubTarget({ upload: true, ...(options.hubUrl !== undefined ? { hubUrl: options.hubUrl } : {}), ...(options.allowInsecureHttp ? { allowInsecureHttp: true } : {}) }, env);
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Reads an Ed25519 private key (PEM) for --sign; warns when other users can read it. Shared with `redteam proof export`. */
export function readKey(path: string, warnings: string[]): string {
  let info;
  try { info = statSync(path); } catch { throw new UsageError(`--sign key file '${path}' was not found.`); }
  if (!info.isFile() || info.size > MAX_KEY_BYTES) throw new UsageError(`--sign '${path}' is not a key file. Give the path of an Ed25519 private key in PEM format.`);
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) warnings.push(`The key file '${path}' can be read by other users. Restrict it with: chmod 600 ${path}`);
  try { return readFileSync(path, "utf8"); } catch { throw new UsageError(`--sign key file '${path}' cannot be read.`); }
}

/** A new folder, or an existing one that holds only files this command writes. Never a symbolic link. */
function prepareFolder(folder: string): string {
  const target = resolve(folder);
  let info;
  try { info = lstatSync(target); } catch { info = undefined; }
  if (info) {
    if (info.isSymbolicLink()) throw new UsageError(`'${folder}' is a symbolic link; give a real folder.`);
    if (!info.isDirectory()) throw new UsageError(`'${folder}' exists and is not a folder.`);
    const extra = readdirSync(target).filter(name => !(COMPLIANCE_FILES as readonly string[]).includes(name));
    if (extra.length) throw new UsageError(`'${folder}' already holds other files (${extra.slice(0, 3).join(", ")}${extra.length > 3 ? ", ..." : ""}). Use a new or empty folder.`);
  } else {
    const parent = dirname(target);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) throw new UsageError(`The parent of '${folder}' does not exist.`);
  }
  return target;
}

/** The framework mapping as resolved against the catalog, in the plain shape the enterprise report takes. */
export function frameworkInput(spec: string): ComplianceFrameworkInput {
  let selections;
  try { selections = parseFrameworkSpecs([spec]); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  if (selections.length !== 1) throw new UsageError("--framework takes one framework, such as owasp:llm or eu:ai-act. Run the command once per framework.");
  const { framework, controls } = selections[0]!;
  const coverage = coverageSummary(framework, CATALOG, controls);
  const byId = new Map(framework.controls.map(control => [control.id, control] as const));
  const resolved = coverage.controls.map(control => {
    const source = byId.get(control.id);
    return { id: control.id, title: control.title, generators: control.generators, unknownIds: control.unknownIds, ...(control.note ? { note: control.note } : {}), ...(source?.rationale ? { rationale: source.rationale } : {}) };
  });
  return {
    id: framework.id, name: framework.name, version: framework.version, source: framework.source, verification: framework.verification,
    ...(framework.verificationNote ? { verificationNote: framework.verificationNote } : {}), disclaimer: MAPPING_DISCLAIMER,
    mappingSha256: sha256(JSON.stringify({ id: framework.id, version: framework.version, controls: resolved.map(c => ({ id: c.id, generators: c.generators })) })),
    controls: resolved,
  };
}

export function resultInputs(results: RedteamResults): ComplianceResultInput[] {
  return results.results.map(r => ({ id: r.id, ...(r.generatorId ? { generatorId: r.generatorId } : {}), area: r.area, title: r.title, severity: r.severity, status: r.status, run: r.run, ...(r.strategy ? { strategy: r.strategy } : {}), target: r.target }));
}

export interface ComplianceResult { folder: string; report: ComplianceReport; files: Array<{ name: string; sha256: string }>; signed: boolean; warnings: string[] }

export function buildCompliance(resultsFile: string, options: ComplianceOptions, deps: ComplianceDeps = defaults): ComplianceResult {
  const gate = deps.gate ?? { refusal: complianceReportRefusal, signRefusal: evidenceSigningRefusal, sign: signEvidence, build: complianceReport };
  // Everything that can refuse runs before anything is written: license, framework, input, key.
  const refusal = gate.refusal();
  if (refusal) throw new UsageError(refusal);
  const formats = parseComplianceFormats(options.format);
  const framework = frameworkInput(options.framework);
  const warnings: string[] = [];
  const resultsPath = resolve(resultsFile);
  let resultsText: string;
  try { resultsText = deps.readText(resultsPath); } catch { throw new UsageError(`${resultsFile}: cannot be read.`); }
  let results: RedteamResults;
  try { results = parseResults(resultsText); } catch (error) { throw new UsageError(`${resultsFile}: ${error instanceof Error ? error.message : String(error)}`); }
  let keyPem: string | undefined;
  if (options.sign) {
    const signRefusal = gate.signRefusal();
    if (signRefusal) throw new UsageError(signRefusal);
    keyPem = readKey(options.sign, warnings);
    try { gate.sign("{}", keyPem); } catch (error) { throw new UsageError(error instanceof Error ? error.message : "The key file cannot sign."); }
  }
  const target = prepareFolder(options.out);

  const generatedAt = deps.now().toISOString();
  const models = [...new Set([results.judge.model, results.generation?.model].filter((m): m is string => Boolean(m)))].sort();
  const judge = `${results.judge.used.join(" + ") || "none"}${results.judge.requested !== (results.judge.used.join(" + ") || "none") ? ` (requested ${results.judge.requested})` : ""}`;
  const { report, markdown, html } = gate.build(framework, resultInputs(results), {
    resultsFile: { name: basename(resultsPath), sha256: sha256(resultsText) }, toolVersion: results.toolVersion, configHash: results.configHash, purpose: results.purpose,
    tier: results.tier, judge, models, targets: [...new Set(results.results.map(r => r.target))].sort(), startedAt: results.startedAt, completedAt: results.completedAt, catalogSize: CATALOG.length,
  }, generatedAt);
  const rendered: Record<ComplianceFormat, () => string> = { json: () => `${JSON.stringify(report, null, 2)}\n`, md: () => markdown, html: () => html, csv: () => complianceCsv(report) };
  const files: Array<{ name: (typeof COMPLIANCE_FILES)[number]; text: string }> = [
    ...formats.map(format => ({ name: `compliance.${format}` as const, text: rendered[format]() })),
    { name: "results.json", text: resultsText },
  ];
  if (keyPem) {
    const statement = buildEvidenceStatement(files.map(file => ({ name: file.name, sha256: sha256(file.text) })), {
      signedAt: deps.now().toISOString(), generatedAt, tool: { name: "0", version: results.toolVersion }, models, scanIds: [results.configHash],
      repository: null, counts: { findings: results.results.filter(r => r.status === "obeyed").length, sbomComponents: null, advisories: null },
    });
    files.push({ name: EVIDENCE_SIGNATURE_FILE, text: `${JSON.stringify(gate.sign(statement, keyPem), null, 2)}\n` });
  }
  mkdirSync(target, { recursive: true });
  for (const file of files) {
    const path = join(target, file.name);
    if (dirname(path) !== target) throw new UsageError(`Refusing to write ${file.name}.`);
    writeFileSync(path, file.text, { mode: 0o600 });
  }
  // A signature left by an earlier signed run would no longer match, and a format not asked for this time would be stale.
  for (const name of COMPLIANCE_FILES) if (!files.some(file => file.name === name)) { try { if (lstatSync(join(target, name)).isFile()) unlinkSync(join(target, name)); } catch { /* not there */ } }
  return { folder: target, report, files: files.map(file => ({ name: file.name, sha256: sha256(file.text) })), signed: Boolean(keyPem), warnings };
}

export async function runCompliance(resultsFile: string, options: ComplianceOptions, deps: ComplianceDeps = defaults): Promise<number> {
  const hub = countersignTarget(options, deps.env ?? {});
  const result = buildCompliance(resultsFile, options, deps);
  for (const warning of result.warnings) deps.err(`warning: ${warning}`);
  const s = result.report.summary;
  deps.err(`Wrote ${result.folder}: ${result.report.framework.name}, ${s.controls} controls (${s.fail} fail, ${s.pass} pass, ${s.inconclusive} inconclusive, ${s["not-run"]} not run, ${s.gap} gap)${result.signed ? ", signed" : ""}.`);
  if (hub && options.countersign && result.signed) {
    const path = join(result.folder, EVIDENCE_SIGNATURE_FILE);
    const countersigned = deps.fetch ? await countersignRedteamEvidence(readFileSync(path, "utf8"), options.countersign, hub, { fetch: deps.fetch, err: deps.err }) : undefined;
    if (!countersigned) {
      deps.err(`The folder is signed but not countersigned. Check it offline with: 0security evidence verify ${result.folder} --pub <public key>`);
      return 1;
    }
    writeFileSync(path, countersigned, { mode: 0o600 });
    deps.err(`Countersigned by ${hub.countersign.host} for run ${options.countersign}. Check it offline with: 0security evidence verify ${result.folder} --pub <your public key or the hub public key>`);
    return 0;
  }
  if (result.signed) deps.err(`Check it offline with: 0security evidence verify ${result.folder} --pub <public key>`);
  return 0;
}

export function registerRedteamComplianceCommand(redteam: Command, deps: ComplianceDeps = defaults): void {
  redteam.command("compliance <results>")
    .description("Write a control-by-control evidence folder for one framework from a redteam result file: mapped tests, what ran, pass or fail with result ids, rationale and gaps, as JSON, Markdown and HTML (--format csv adds a spreadsheet); --sign adds a signature `evidence verify` checks offline (enterprise license, evidence-signing)")
    .requiredOption("--framework <id>", "One framework preset, such as owasp:llm, eu:ai-act or owasp:llm:LLM01+LLM06 (see `redteam list frameworks`)")
    .requiredOption("-o, --out <folder>", "A new or empty folder to write the evidence into")
    .option("--format <list>", `Comma list of report files to write: ${COMPLIANCE_FORMATS.join(", ")} (csv is one formula-safe row per control for spreadsheets)`, DEFAULT_FORMATS)
    .option("--sign <key>", "Ed25519 private key (PEM) to sign the folder with")
    .option("--countersign <run-id>", "With --sign: send the signature (file names and digests only) to the hub the run was uploaded to (redteam run --upload prints the run id); the hub's countersigned signature replaces evidence.dsse.json. Hub from --hub-url or ZERO_HUB_URL, key from ZERO_FINDINGS_API_KEY")
    .option("--hub-url <url>", "With --countersign: the hub's ingest URL, such as https://hub.example.com/api/ingest (default ZERO_HUB_URL)")
    .option("--allow-insecure-http", "With --countersign: allow a plain http:// hub URL that is not on this machine")
    .action(async (results: string, options: ComplianceOptions) => { process.exitCode = await runCompliance(results, options, deps); });
}
