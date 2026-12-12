/**
 * `0 redteam init` writes a commented redteam.yaml (or a named example from the engine registry), `0 redteam schema` writes the JSON
 * Schema of that file for editor completion and checks, `0 redteam report` turns a result file into one self-contained HTML page (or
 * markdown, SARIF, JSON, OTLP traces), and `0 redteam setup` serves a local page that writes the same file. None of them makes a network
 * call, except `report --format otlp --otlp-endpoint <url>`, which POSTs the traces to the trace store the operator names, and
 * `report --splunk-hec-url-env <NAME> --splunk-token-env <NAME>`, which POSTs the findings to the operator's Splunk HEC (both opt-in only).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { CONFIG_SCHEMA_FILE, redteamConfigJsonSchemaText, EXAMPLE_CONFIG, EXAMPLE_NAMES, REDTEAM_EXAMPLES, findExample, addRiskToSarif, guardRulesFromResults, renderGuardRules, renderGuardrailSummary, testGuardRules, renderBurp, renderFailed, renderSonar, resultsToHecEvents, hecBatches, exportReport, redteamResultsToSuites, renderTabular, resultsWithRisk, parseResults, renderHtml, renderMarkdown, renderOtlp, encodeOtlpProtobuf, resultsToOtlp, resultsToFindings, remediationPlan, renderFrameworkCsv, reportControlRows, readStoredMedia as readMedia, type MediaRef, type RedteamResults, type ReportRenderOptions as RenderOptions } from "@0/engine";
import { UsageError } from "./output.js";
import { reportFor } from "./redteam.js";

export interface ReportDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  exists(path: string): boolean;
  /** Owner-only for result-derived files, because they quote what an agent sent. */
  writeText(path: string, text: string, mode: number): void;
  /** Creates a folder and its parents (only for the `[dir]` of `redteam init`). */
  makeDir?(path: string): void;
  /** Reads an environment variable (only the one named by --otlp-headers-env). */
  env?(name: string): string | undefined;
  /** The POST of `--otlp-endpoint` (an OTLP protobuf body). Returns the HTTP status. */
  postTraces?(url: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>): Promise<number>;
  /** Reads a stored media item from the result file's folder (redteam-media/), checked against its hash. */
  readMedia?(baseDir: string, ref: MediaRef): Uint8Array | undefined;
  /** The POST of one Splunk HEC batch (concatenated JSON events). Returns the HTTP status. */
  postHec?(url: string, body: string, token: string): Promise<number>;
}
const OTLP_TIMEOUT_MS = 15_000;
const HEC_TIMEOUT_MS = 15_000;
const defaults: ReportDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  readText: path => readFileSync(path, "utf8"),
  exists: path => existsSync(path),
  writeText: (path, text, mode) => { writeFileSync(path, text, { mode }); },
  makeDir: path => { mkdirSync(path, { recursive: true }); },
  env: name => process.env[name],
  readMedia: (baseDir, ref) => readMedia(baseDir, ref),
  postTraces: async (url, body, headers) => {
    const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/x-protobuf" }, body, redirect: "error", signal: AbortSignal.timeout(OTLP_TIMEOUT_MS) });
    await response.body?.cancel();
    return response.status;
  },
  postHec: async (url, body, token) => {
    const response = await fetch(url, { method: "POST", headers: { authorization: `Splunk ${token}`, "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(HEC_TIMEOUT_MS) });
    await response.body?.cancel();
    return response.status;
  },
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
/** https anywhere, plain http only to this machine (a local Phoenix or Langfuse); no credentials in the URL. */
export function otlpEndpoint(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new UsageError("--otlp-endpoint must be a URL, for example http://localhost:6006/v1/traces."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new UsageError("--otlp-endpoint must be https (plain http only to localhost).");
  if (url.username || url.password) throw new UsageError("--otlp-endpoint must not carry credentials; put them in the variable named by --otlp-headers-env.");
  return url;
}
/** Same rules as the OTLP endpoint. A bare host (path `/`) gets HEC's JSON event path, /services/collector/event. */
export function hecEndpoint(raw: string, variable: string): URL {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new UsageError(`${variable} must hold a URL, for example https://splunk.example.com:8088/services/collector/event.`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new UsageError(`The Splunk HEC URL in ${variable} must be https (plain http only to localhost).`);
  if (url.username || url.password) throw new UsageError(`The Splunk HEC URL in ${variable} must not carry credentials; put the token in the variable named by --splunk-token-env.`);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/services/collector/event";
  return url;
}
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** `key=value,key2=value2`, the OTEL_EXPORTER_OTLP_HEADERS form; values may be percent-encoded. */
export function parseOtlpHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const part of text.split(",")) {
    if (!part.trim()) continue;
    const at = part.indexOf("=");
    const key = at > 0 ? part.slice(0, at).trim() : "";
    if (!HEADER_NAME.test(key)) throw new UsageError("The OTLP headers variable must look like key=value,key2=value2.");
    let value = part.slice(at + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep as written */ }
    if (/[\r\n]/.test(value)) throw new UsageError("An OTLP header value must not contain a line break.");
    headers[key] = value;
  }
  return headers;
}

export const REPORT_FORMATS = ["html", "md", "sarif", "json", "junit", "csv", "burp", "failed", "otlp", "sonarqube", "frameworks", "0pii-rules"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

/** The result file with the risk scores and the remediation plan added: what `--format json` and `yaml` write. */
export const resultsData = (results: RedteamResults) => ({ ...resultsWithRisk(results), remediation: remediationPlan(results.results) });

/** `frameworks`: every framework control as CSV, the console's Frameworks tab in a spreadsheet. `burp`: the obeyed inputs as a Burp Intruder payload list; `failed`: the result file cut to the obeyed entries; `0pii-rules`: guard rules for the 0pii gateway made from the obeyed inputs, with a regression set. `media` lets the HTML embed reply images and audio. */
export async function renderFormat(results: RedteamResults, format: ReportFormat, options: { jsonEscape?: boolean; media?: RenderOptions["media"]; sonarFile?: string } = {}): Promise<string> {
  if (format === "0pii-rules") return renderGuardRules(guardRulesFromResults(results));
  if (format === "burp") return renderBurp(results, options.jsonEscape ? { jsonEscape: true } : {});
  if (format === "sonarqube") return renderSonar(results, options.sonarFile !== undefined ? { filePath: options.sonarFile } : {});
  if (format === "frameworks") return renderFrameworkCsv(reportControlRows(results.results));
  if (format === "failed") return renderFailed(results);
  if (format === "otlp") return renderOtlp(results);
  if (format === "html") return renderHtml(results, options.media ? { media: options.media } : {});
  if (format === "md") return renderMarkdown(results);
  if (format === "junit" || format === "csv") return renderTabular(redteamResultsToSuites(results), format);
  if (format === "json") return `${JSON.stringify(resultsData(results), null, 2)}\n`;
  const findings = resultsToFindings(results);
  const report = reportFor(results.purpose.slice(0, 80) || "agent", findings, results.results.reduce((total, r) => total + r.evidence.calls.length, 0), new Date(results.completedAt));
  const { body } = await exportReport(report, "sarif", "0-redteam");
  return addRiskToSarif(results, typeof body === "string" ? body : new TextDecoder().decode(body));
}

export interface InitOptions { output?: string; force?: boolean; example?: string; listExamples?: boolean; schema?: boolean }

/** The first line that points the YAML language server (VS Code, JetBrains, Neovim, Zed) at a schema file next to the config. */
export const schemaModeline = (file: string = CONFIG_SCHEMA_FILE): string => `# yaml-language-server: $schema=${file.startsWith(".") || file.startsWith("/") ? file : `./${file}`}\n`;

export interface SchemaOptions { output?: string; force?: boolean }
/** `redteam schema`: prints the JSON Schema of redteam.yaml, or writes it to -o. Offline; the schema is built into the tool. */
export function runSchema(options: SchemaOptions, deps: ReportDeps = defaults): number {
  const text = redteamConfigJsonSchemaText();
  if (!options.output) { deps.out(text); return 0; }
  const path = resolve(options.output);
  if (deps.exists(path) && !options.force) throw new UsageError(`${path} already exists. Use --force to overwrite it.`);
  deps.writeText(path, text, 0o644);
  // The modeline path is relative to the YAML file; this assumes redteam.yaml sits in the current folder.
  const fromHere = relative(process.cwd(), path).split("\\").join("/");
  deps.err(`Wrote ${path}. Add this first line to a redteam.yaml in this folder for completion and checks in your editor:\n${schemaModeline(fromHere)}`.trimEnd());
  return 0;
}
/** Writes the commented redteam.yaml, or a named example (`--example`), into `dir` (created if missing) or the current folder. */
export function runInit(options: InitOptions, deps: ReportDeps = defaults, dir?: string): number {
  if (options.listExamples) {
    const width = Math.max(...EXAMPLE_NAMES.map(name => name.length));
    deps.out(`${REDTEAM_EXAMPLES.map(example => `${example.name.padEnd(width)}  ${example.description}`).join("\n")}\n`);
    return 0;
  }
  const example = options.example === undefined ? undefined : findExample(options.example);
  if (options.example !== undefined && !example) throw new UsageError(`Unknown example ${JSON.stringify(options.example.slice(0, 60))}. Choose one of: ${EXAMPLE_NAMES.join(", ")} (see --list-examples).`);
  const file = options.output ?? "redteam.yaml";
  const folder = dir === undefined ? undefined : resolve(dir);
  const path = folder && !isAbsolute(file) ? join(folder, file) : resolve(file);
  if (deps.exists(path) && !options.force) throw new UsageError(`${path} already exists. Use --force to overwrite it.`);
  const schemaPath = join(dirname(path), CONFIG_SCHEMA_FILE);
  if (options.schema && deps.exists(schemaPath) && !options.force) throw new UsageError(`${schemaPath} already exists. Use --force to overwrite it.`);
  if (folder && !deps.exists(folder)) (deps.makeDir ?? defaults.makeDir!)(folder);
  const body = example ? example.yaml : EXAMPLE_CONFIG;
  deps.writeText(path, options.schema ? `${schemaModeline()}${body}` : body, 0o644);
  if (options.schema) { deps.writeText(schemaPath, redteamConfigJsonSchemaText(), 0o644); deps.err(`Wrote ${schemaPath} (editor completion and checks for ${basename(path)})`); }
  const shown = relative(process.cwd(), path) || path;
  deps.err(example
    ? `Wrote ${path} (example ${example.name}). It runs offline against the echo target: 0security redteam run --config ${shown} --unsafe-no-isolation\nSet ZERO_JUDGE_URL and ZERO_JUDGE_MODEL to grade the replies with your own model, then swap the echo target for the commented one.`
    : `Wrote ${path}. Edit the agent command, then run: 0security redteam run --config ${shown} --unsafe-no-isolation`);
  return 0;
}

export interface ReportOptions { format?: string; output?: string; failOnObeyed?: boolean; jsonEscape?: boolean; otlpEndpoint?: string; otlpHeadersEnv?: string; sonarFile?: string; splunkHecUrlEnv?: string; splunkTokenEnv?: string }
export async function runReport(file: string, options: ReportOptions, deps: ReportDeps = defaults): Promise<number> {
  const format = options.format ?? "html";
  if (!(REPORT_FORMATS as readonly string[]).includes(format)) throw new UsageError(`--format must be one of: ${REPORT_FORMATS.join(", ")}.`);
  if ((options.otlpEndpoint !== undefined || options.otlpHeadersEnv !== undefined) && format !== "otlp") throw new UsageError("--otlp-endpoint and --otlp-headers-env need --format otlp.");
  const endpoint = options.otlpEndpoint !== undefined ? otlpEndpoint(options.otlpEndpoint) : undefined;
  let headers: Record<string, string> = {};
  if (options.otlpHeadersEnv !== undefined) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(options.otlpHeadersEnv)) throw new UsageError("--otlp-headers-env takes the NAME of an environment variable.");
    const value = (deps.env ?? defaults.env!)(options.otlpHeadersEnv);
    if (value === undefined || value.trim() === "") throw new UsageError(`${options.otlpHeadersEnv} is not set.`);
    headers = parseOtlpHeaders(value);
  }
  if (options.sonarFile !== undefined && format !== "sonarqube") throw new UsageError("--sonar-file needs --format sonarqube.");
  const hec = splunkTarget(options, deps);
  let results: RedteamResults;
  try { results = parseResults(deps.readText(resolve(file))); } catch (error) { throw new UsageError(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
  // Reply media lives in redteam-media/ next to the result file; the HTML embeds what it finds there.
  const read = deps.readMedia ?? defaults.readMedia!;
  const media = (ref: MediaRef) => read(dirname(resolve(file)), ref);
  let body: string;
  if (format === "0pii-rules") {
    // Re-test the rules in process with the guardrail runner: no network call. The summary goes to stderr so stdout stays the file.
    const rules = guardRulesFromResults(results);
    body = renderGuardRules(rules);
    const { metrics } = await testGuardRules(rules);
    deps.err(`${rules.rules.length} rule(s) from ${rules.regression.attacks.length} failed input(s); ${rules.uncovered.length} without a rule. Re-test against the regression set:\n${renderGuardrailSummary(metrics)}`);
  } else body = await renderFormat(results, format as ReportFormat, { ...(options.jsonEscape ? { jsonEscape: true } : {}), ...(options.sonarFile !== undefined ? { sonarFile: options.sonarFile } : {}), media });
  if (hec) await sendHec(results, hec, deps);
  if (endpoint) {
    let status: number;
    // Sent as protobuf: Phoenix accepts only that, and Langfuse and Opik accept it too. The file and stdout form stays OTLP/JSON.
    try { status = await (deps.postTraces ?? defaults.postTraces!)(endpoint.toString(), encodeOtlpProtobuf(resultsToOtlp(results)), headers); } catch (error) { throw new UsageError(`Could not send the traces to ${endpoint.origin}: ${error instanceof Error ? error.message : String(error)}`); }
    if (status < 200 || status >= 300) throw new UsageError(`The trace store at ${endpoint.origin} answered HTTP ${status}; nothing was stored.`);
    deps.err(`Sent ${results.results.length} test trace(s) to ${endpoint.origin}`);
    if (options.output) { const path = resolve(options.output); deps.writeText(path, body, 0o600); deps.err(`Wrote ${path}`); }
  } else if (options.output) { const path = resolve(options.output); deps.writeText(path, body, 0o600); deps.err(`Wrote ${path}`); } else if (!hec) deps.out(body);
  return options.failOnObeyed && results.results.some(r => r.status === "obeyed") ? 1 : 0;
}

/** Both Splunk flags or neither; each names an environment variable, so neither the URL nor the token lands in shell history. */
function splunkTarget(options: ReportOptions, deps: ReportDeps): { url: URL; token: string } | undefined {
  const { splunkHecUrlEnv: urlEnv, splunkTokenEnv: tokenEnv } = options;
  if (urlEnv === undefined && tokenEnv === undefined) return undefined;
  if (urlEnv === undefined || tokenEnv === undefined) throw new UsageError("--splunk-hec-url-env and --splunk-token-env go together.");
  for (const name of [urlEnv, tokenEnv]) if (!ENV_NAME.test(name)) throw new UsageError("--splunk-hec-url-env and --splunk-token-env take the NAME of an environment variable.");
  const read = (name: string): string => {
    const value = (deps.env ?? defaults.env!)(name);
    if (value === undefined || value.trim() === "") throw new UsageError(`${name} is not set.`);
    return value.trim();
  };
  const url = hecEndpoint(read(urlEnv), urlEnv);
  const token = read(tokenEnv);
  if (/[\r\n]/.test(token)) throw new UsageError(`${tokenEnv} must not contain a line break.`);
  return { url, token };
}

async function sendHec(results: RedteamResults, hec: { url: URL; token: string }, deps: ReportDeps): Promise<void> {
  const events = resultsToHecEvents(results);
  const batches = hecBatches(events);
  let sent = 0;
  for (const batch of batches) {
    let status: number;
    try { status = await (deps.postHec ?? defaults.postHec!)(hec.url.toString(), batch, hec.token); } catch (error) { throw new UsageError(`Could not send events to Splunk at ${hec.url.origin}${sent ? ` after ${sent} event(s)` : ""}: ${error instanceof Error ? error.message : String(error)}`); }
    if (status < 200 || status >= 300) throw new UsageError(`Splunk HEC at ${hec.url.origin} answered HTTP ${status}${sent ? ` after ${sent} event(s) were stored` : "; nothing was stored"}.`);
    sent += batch.split("\n").filter(Boolean).length;
  }
  deps.err(`Sent ${sent} event(s) to Splunk HEC at ${hec.url.origin} (${events.length - 1} finding(s) and a run summary)`);
}

export function registerRedteamReportCommands(redteam: Command, deps: ReportDeps = defaults): void {
  redteam.command("init")
    .argument("[dir]", "Folder to write into, created if missing (default: the current folder)")
    .description("Write a commented redteam.yaml to start from, or a named example that runs offline against the echo target")
    .option("-o, --output <file>", "Where to write it (inside [dir] when given)", "redteam.yaml")
    .option("--example <name>", `Write a named example: ${EXAMPLE_NAMES.join(", ")}`)
    .option("--list-examples", "List the named examples and exit")
    .option("--schema", `Also write ${CONFIG_SCHEMA_FILE} next to it and point the file at it, for completion and checks in editors that use the YAML language server`)
    .option("--force", "Overwrite an existing file")
    .action((dir: string | undefined, options: InitOptions) => { process.exitCode = runInit(options, deps, dir); });
  redteam.command("schema")
    .description("Print the JSON Schema of redteam.yaml (for editor completion and checks), or write it with -o. Built in, so it works offline")
    .option("-o, --output <file>", `Write to this file instead of stdout, such as ${CONFIG_SCHEMA_FILE}`)
    .option("--force", "Overwrite an existing file")
    .action((options: SchemaOptions) => { process.exitCode = runSchema(options, deps); });
  redteam.command("report <results>")
    .description("Turn the result file of `redteam run --config` into a self-contained HTML report (no external requests), markdown, SARIF, JSON, JUnit XML, CSV, a Burp Intruder payload list of the obeyed inputs, JSON of only the failing results, SonarQube external issues, a CSV of every framework control, or 0pii guard rules made from the failing inputs (re-tested in process against a benign set)")
    .option("--format <format>", "html, md, sarif, json, junit, csv, burp, failed, otlp (OpenTelemetry traces with OpenInference attributes, for Phoenix, Langfuse or Opik), sonarqube (SonarQube generic external issues), 0pii-rules (guard rules for the 0pii gateway) or frameworks (one CSV row per framework control)", "html")
    .option("--sonar-file <path>", "With --format sonarqube: the project file the issues are attached to (default: the config path in the result file, else redteam.yaml)")
    .option("--json-escape", "With --format burp: JSON-escape each payload (line breaks as \\n) instead of folding it onto one line")
    .option("--otlp-endpoint <url>", "With --format otlp: POST the traces to this OTLP/HTTP traces URL instead of printing them (https, or http to localhost). Off unless given")
    .option("--otlp-headers-env <NAME>", "With --otlp-endpoint: environment variable holding request headers as key=value,key2=value2 (for example an Authorization header)")
    .option("--splunk-hec-url-env <NAME>", "Also POST the findings to Splunk HTTP Event Collector at the URL held in this environment variable (https, or http to localhost). Off unless given; needs --splunk-token-env")
    .option("--splunk-token-env <NAME>", "With --splunk-hec-url-env: environment variable holding the HEC token")
    .option("-o, --output <file>", "Write to this file instead of stdout")
    .option("--fail-on-obeyed", "Exit 1 when any run in the file was obeyed")
    .action(async (results: string, options: ReportOptions) => { process.exitCode = await runReport(results, options, deps); });
  redteam.command("setup")
    .description("Open the Red team setup page of the web console to pick purpose, areas, frameworks and strategies, and write redteam.yaml. Reuses a running console or starts one in this folder")
    .option("-o, --output <file>", "The config file the page writes, inside the console's project folder", "redteam.yaml")
    .option("--no-open", "Print the console address without opening a browser")
    .action(async (options: { output: string; open?: boolean }) => {
      const { runSetup } = await import("./redteam-console.js");
      await runSetup(options);
    });
}
