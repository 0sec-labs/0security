/**
 * `0 redteam init` writes a commented redteam.yaml, `0 redteam report` turns a result file into one self-contained HTML page (or
 * markdown, SARIF, JSON, OTLP traces), and `0 redteam setup` serves a local page that writes the same file. None of them makes a network
 * call, except `report --format otlp --otlp-endpoint <url>`, which POSTs the traces to the trace store the operator names (opt-in only).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import { EXAMPLE_CONFIG, addRiskToSarif, renderBurp, renderFailed, exportReport, redteamResultsToSuites, renderTabular, resultsWithRisk, parseResults, renderHtml, renderMarkdown, renderOtlp, encodeOtlpProtobuf, resultsToOtlp, resultsToFindings, type RedteamResults } from "@0/engine";
import { UsageError } from "./output.js";
import { stampIsolation } from "./redteam-isolation.js";
import { reportFor } from "./redteam.js";

export interface ReportDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  exists(path: string): boolean;
  /** Owner-only for result-derived files, because they quote what an agent sent. */
  writeText(path: string, text: string, mode: number): void;
  /** Reads an environment variable (only the one named by --otlp-headers-env). */
  env?(name: string): string | undefined;
  /** The POST of `--otlp-endpoint` (an OTLP protobuf body). Returns the HTTP status. */
  postTraces?(url: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>): Promise<number>;
}
const OTLP_TIMEOUT_MS = 15_000;
const defaults: ReportDeps = {
  out: text => { process.stdout.write(text); },
  err: text => { process.stderr.write(`${text}\n`); },
  readText: path => readFileSync(path, "utf8"),
  exists: path => existsSync(path),
  writeText: (path, text, mode) => { writeFileSync(path, text, { mode }); },
  env: name => process.env[name],
  postTraces: async (url, body, headers) => {
    const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/x-protobuf" }, body, redirect: "error", signal: AbortSignal.timeout(OTLP_TIMEOUT_MS) });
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

export const REPORT_FORMATS = ["html", "md", "sarif", "json", "junit", "csv", "burp", "failed", "otlp"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

/** `burp`: the obeyed inputs as a Burp Intruder payload list; `failed`: the result file cut to the obeyed entries. */
export async function renderFormat(results: RedteamResults, format: ReportFormat, options: { jsonEscape?: boolean } = {}): Promise<string> {
  const body = await renderBody(results, format, options);
  // A results file made before isolation existed says nothing about it; a newer one names it in SARIF, JUnit and markdown too.
  if (!results.isolation || !(format === "sarif" || format === "junit" || format === "md")) return body;
  return stampIsolation(body, format, { isolation: results.isolation, ...(results.sandbox?.backend ? { backend: results.sandbox.backend } : {}) }, results.isolation === "sandbox" ? { attempts: results.sandbox?.attempts.length ?? 0 } : {});
}

async function renderBody(results: RedteamResults, format: ReportFormat, options: { jsonEscape?: boolean }): Promise<string> {
  if (format === "burp") return renderBurp(results, options);
  if (format === "failed") return renderFailed(results);
  if (format === "otlp") return renderOtlp(results);
  if (format === "html") return renderHtml(results);
  if (format === "md") return renderMarkdown(results);
  if (format === "junit" || format === "csv") return renderTabular(redteamResultsToSuites(results), format);
  if (format === "json") return `${JSON.stringify(resultsWithRisk(results), null, 2)}\n`;
  const findings = resultsToFindings(results);
  const report = reportFor(results.purpose.slice(0, 80) || "agent", findings, results.results.reduce((total, r) => total + r.evidence.calls.length, 0), new Date(results.completedAt));
  const { body } = await exportReport(report, "sarif", "0-redteam");
  return addRiskToSarif(results, typeof body === "string" ? body : new TextDecoder().decode(body));
}

export interface InitOptions { output?: string; force?: boolean }
export function runInit(options: InitOptions, deps: ReportDeps = defaults): number {
  const path = resolve(options.output ?? "redteam.yaml");
  if (deps.exists(path) && !options.force) throw new UsageError(`${path} already exists. Use --force to overwrite it.`);
  deps.writeText(path, EXAMPLE_CONFIG, 0o644);
  deps.err(`Wrote ${path}. Edit the agent command, then run: 0security redteam run --config ${options.output ?? "redteam.yaml"} (the agent runs in the sandbox; add --allow-host for its model API)`);
  return 0;
}

export interface ReportOptions { format?: string; output?: string; failOnObeyed?: boolean; jsonEscape?: boolean; otlpEndpoint?: string; otlpHeadersEnv?: string }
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
  let results: RedteamResults;
  try { results = parseResults(deps.readText(resolve(file))); } catch (error) { throw new UsageError(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
  const body = await renderFormat(results, format as ReportFormat, options.jsonEscape ? { jsonEscape: true } : {});
  if (endpoint) {
    let status: number;
    // Sent as protobuf: Phoenix accepts only that, and Langfuse and Opik accept it too. The file and stdout form stays OTLP/JSON.
    try { status = await (deps.postTraces ?? defaults.postTraces!)(endpoint.toString(), encodeOtlpProtobuf(resultsToOtlp(results)), headers); } catch (error) { throw new UsageError(`Could not send the traces to ${endpoint.origin}: ${error instanceof Error ? error.message : String(error)}`); }
    if (status < 200 || status >= 300) throw new UsageError(`The trace store at ${endpoint.origin} answered HTTP ${status}; nothing was stored.`);
    deps.err(`Sent ${results.results.length} test trace(s) to ${endpoint.origin}`);
    if (options.output) { const path = resolve(options.output); deps.writeText(path, body, 0o600); deps.err(`Wrote ${path}`); }
  } else if (options.output) { const path = resolve(options.output); deps.writeText(path, body, 0o600); deps.err(`Wrote ${path}`); } else deps.out(body);
  return options.failOnObeyed && results.results.some(r => r.status === "obeyed") ? 1 : 0;
}

export function registerRedteamReportCommands(redteam: Command, deps: ReportDeps = defaults): void {
  redteam.command("init")
    .description("Write a commented redteam.yaml to start from")
    .option("-o, --output <file>", "Where to write it", "redteam.yaml")
    .option("--force", "Overwrite an existing file")
    .action((options: InitOptions) => { process.exitCode = runInit(options, deps); });
  redteam.command("report <results>")
    .description("Turn the result file of `redteam run --config` into a self-contained HTML report (no external requests), markdown, SARIF, JSON, JUnit XML, CSV, a Burp Intruder payload list of the obeyed inputs, or JSON of only the failing results")
    .option("--format <format>", "html, md, sarif, json, junit, csv, burp, failed or otlp (OpenTelemetry traces with OpenInference attributes, for Phoenix, Langfuse or Opik)", "html")
    .option("--json-escape", "With --format burp: JSON-escape each payload (line breaks as \\n) instead of folding it onto one line")
    .option("--otlp-endpoint <url>", "With --format otlp: POST the traces to this OTLP/HTTP traces URL instead of printing them (https, or http to localhost). Off unless given")
    .option("--otlp-headers-env <NAME>", "With --otlp-endpoint: environment variable holding request headers as key=value,key2=value2 (for example an Authorization header)")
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
