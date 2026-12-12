// `0 config get audit` — the local append-only log of privileged actions, as on the web Settings > Audit log page.
import { chmodSync, closeSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import type { Command } from "commander";
import { VERSION } from "@0/engine/shared";
import { AUDIT_EXPORT_FORMATS, auditCheckpointHashAt, auditHashAtId, ingestAgentTrace, requestAnchor, verifyAnchorReceipt, checkAuditChainFile, formatAuditChainFile, formatAuditEvent, listAudit, parseAuditTime, planAuditPrune, pruneAuditLog, queryAuditChainRows, queryAuditEvents, resolveOsecDbPath, verifyAuditLog, type AuditChainRow, type AuditEvent, type AuditExportFormat, type AuditRangeQuery } from "@0/engine/storage";
import { AuditRequestError, auditAnchorRefusal, auditExportRefusal, auditProofExport, auditPrune, type AuditChainSource } from "../enterprise-bridge.js";
import { printJson, renderTable, sinks, UsageError, type ConsoleCommandDeps, type JsonOption } from "./console-support.js";
import { requestBackfill } from "../siem-push.js";

export interface AuditLogOptions extends JsonOption { q?: string; limit?: string; before?: string }

function positive(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new UsageError(`--${name} must be a positive integer.`);
  return parsed;
}

export function runAuditLog(options: AuditLogOptions, deps: ConsoleCommandDeps = {}): void {
  const io = sinks(deps);
  try {
    const limit = positive("limit", options.limit);
    const before = positive("before", options.before);
    const page = listAudit({ ...(limit ? { limit } : {}), ...(before ? { before } : {}), q: options.q ?? "" }, { dbPath: resolveOsecDbPath(deps.dbPath) });
    if (options.json) printJson(io, page);
    else if (!page.events.length) io.out("No audit events.");
    else {
      io.out(renderTable(["ID", "TIME", "ACTOR", "ACTION", "SUBJECT", "OUTCOME"], page.events.map((e: AuditEvent) => [String(e.id), e.ts, e.actor, e.action, e.subject, e.outcome])));
      if (page.nextBefore) io.out(`More: --before ${page.nextBefore}`);
    }
    io.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read the audit log.";
    io.err(options.json ? JSON.stringify({ error: message }) : `error: ${message}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

export interface AuditExportOptions {
  format?: string; since?: string; until?: string; limit?: string; type?: string[]; output?: string; follow?: boolean;
  /** Rows with their hashes and a trailer, checkable offline with `config audit-verify --file`. Needs the audit-chain license. */
  withProof?: boolean;
}

export interface AuditExportDeps extends ConsoleCommandDeps {
  /** Stops --follow (tests). Defaults to Ctrl+C. */
  signal?: AbortSignal;
  /** Milliseconds between polls with --follow. */
  pollMs?: number;
  now?: () => Date;
}

const sleepUnlessAborted = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(() => { signal.removeEventListener("abort", done); resolve(); }, ms);
  const done = () => { clearTimeout(timer); resolve(); };
  signal.addEventListener("abort", done, { once: true });
});

/** The free chain helpers from the open engine, handed to the license-gated enterprise code. */
const chainSource: AuditChainSource<AuditChainRow, { dbPath: string }> = {
  queryRows: (query, target) => queryAuditChainRows(query, target),
  formatFile: formatAuditChainFile,
  checkFile: checkAuditChainFile,
  planPrune: planAuditPrune,
  pruneLog: pruneAuditLog,
};

const asUsage = (error: unknown): unknown => error instanceof AuditRequestError ? new UsageError(error.message) : error;

/** Writes the audit log as NDJSON, CEF or RFC 5424 syslog lines, oldest first. Exit 0 ok, 1 failure, 2 usage. */
export async function runAuditExport(options: AuditExportOptions, deps: AuditExportDeps = {}): Promise<void> {
  const io = sinks(deps);
  let fd: number | undefined;
  try {
    const format = (options.format ?? "ndjson").toLowerCase();
    if (!(AUDIT_EXPORT_FORMATS as readonly string[]).includes(format)) throw new UsageError(`--format must be one of ${AUDIT_EXPORT_FORMATS.join(", ")}.`);
    const now = deps.now?.() ?? new Date();
    const range: AuditRangeQuery = {};
    try {
      if (options.since) range.since = parseAuditTime(options.since, now);
      if (options.until) range.until = parseAuditTime(options.until, now);
    } catch (error) { throw new UsageError(error instanceof Error ? error.message : "Invalid time."); }
    if (range.since && range.until && range.since >= range.until) throw new UsageError("--since must be earlier than --until.");
    const limit = positive("limit", options.limit);
    if (limit) range.limit = limit;
    const types = (options.type ?? []).flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
    if (types.length) range.types = types;
    if (options.follow && (range.until || limit)) throw new UsageError("--follow cannot be combined with --until or --limit.");

    if (!options.withProof) {
      // Plain export is paid (audit-export). The export with proof below has its own gate (audit-chain), which is checked inside the enterprise code.
      const refusal = auditExportRefusal();
      if (refusal) throw new UsageError(`${refusal} Verifying the audit log (audit-verify) stays free.`);
    }
    if (options.withProof) {
      // The paid part (license check, unbroken-run check, proof text) is in enterprise/src/audit/chain.ts.
      let proof;
      try {
        proof = auditProofExport(chainSource, { dbPath: resolveOsecDbPath(deps.dbPath) }, { format, follow: Boolean(options.follow), hasTypeFilter: types.length > 0, range, createdAt: now.toISOString() });
      } catch (error) { throw asUsage(error); }
      const { text } = proof;
      if (options.output) {
        fd = openSync(options.output, "w", 0o600);
        try { chmodSync(options.output, 0o600); } catch { /* not supported on this file system */ }
        writeSync(fd, text);
      } else io.out(text.trimEnd());
      io.err(`${options.output ? `Wrote ${proof.rows} chained event${proof.rows === 1 ? "" : "s"} with proof to ${options.output}. ` : ""}Head hash: ${proof.headHash ?? "none"}. Check the file with: 0security config audit-verify --file <file>`);
      io.exit(0);
      return;
    }
    if (options.output) {
      fd = openSync(options.output, "w", 0o600);
      try { chmodSync(options.output, 0o600); } catch { /* not supported on this file system */ }
    }
    const ctx = { host: hostname(), version: VERSION };
    const target = { dbPath: resolveOsecDbPath(deps.dbPath) };
    let written = 0;
    const emit = (events: AuditEvent[]) => {
      for (const event of events) {
        const line = formatAuditEvent(event, format as AuditExportFormat, ctx);
        if (fd !== undefined) writeSync(fd, `${line}
`); else io.out(line);
        written += 1;
      }
    };
    const first = queryAuditEvents(range, target);
    emit(first);
    if (options.follow) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      const signal = deps.signal ?? controller.signal;
      if (!deps.signal) process.once("SIGINT", stop);
      let last = first.at(-1)?.id ?? queryAuditEvents({ limit: 1 }, target).at(-1)?.id ?? 0;
      try {
        while (!signal.aborted) {
          await sleepUnlessAborted(deps.pollMs ?? 1000, signal);
          if (signal.aborted) break;
          const more = queryAuditEvents({ ...range, afterId: last }, target);
          if (more.length) { emit(more); last = more.at(-1)!.id; }
        }
      } finally { process.removeListener("SIGINT", stop); }
    }
    if (fd !== undefined) io.err(`Wrote ${written} event${written === 1 ? "" : "s"} to ${options.output}.`);
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not export the audit log."}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Checks the audit log hash chain offline. Free: no license. Exit 0 intact, 1 broken or unreadable, 2 usage. */
export function runAuditVerify(options: JsonOption & { file?: string; anchor?: string; tsaCa?: string }, deps: ConsoleCommandDeps = {}): void {
  if (options.anchor) { runAuditVerifyAnchor(options.anchor, options, deps); return; }
  if (options.file) { runAuditVerifyFile(options.file, options, deps); return; }
  const io = sinks(deps);
  try {
    const report = verifyAuditLog({ dbPath: resolveOsecDbPath(deps.dbPath) });
    if (options.json) printJson(io, report);
    else if (report.ok) {
      const parts = [`${report.rows} chained event${report.rows === 1 ? "" : "s"}`];
      if (report.firstId !== null) parts.push(`ids ${report.firstId} to ${report.lastId}`);
      if (report.rotatedRows) parts.push(`${report.rotatedRows} older event${report.rotatedRows === 1 ? "" : "s"} rotated out and covered by ${report.checkpoints} checkpoint${report.checkpoints === 1 ? "" : "s"}`);
      io.out(`Audit log chain intact: ${parts.join(", ")}.`);
      if (report.unchainedRows) io.out(`${report.unchainedRows} older event${report.unchainedRows === 1 ? " was" : "s were"} written before the chain existed and cannot be verified.`);
      if (report.headHash) io.out(`Head hash: ${report.headHash}`);
      io.out("This shows the log is consistent. Keep a copy of the head hash elsewhere (for example in your SIEM) to detect a rewritten log.");
    } else {
      const brk = report.firstBreak!;
      io.out(`Audit log chain BROKEN${brk.id === null ? "" : ` at event ${brk.id}`}: ${brk.reason}.`);
      io.out("Events from that point on cannot be trusted.");
    }
    io.exit(report.ok ? 0 : 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read the audit log.";
    io.err(options.json ? JSON.stringify({ error: message }) : `error: ${message}`);
    io.exit(1);
  }
}

/** Reads the PEM trust anchors named by --tsa-ca or ZERO_AUDIT_TSA_CA; undefined when none is named. */
function readTsaCa(path: string | undefined, deps: ConsoleCommandDeps): string | undefined {
  const file = path ?? (deps.env ?? process.env).ZERO_AUDIT_TSA_CA;
  if (!file) return undefined;
  try { return readFileSync(file, "utf8"); } catch { throw new UsageError(`Cannot read the TSA trust anchor file '${file}'.`); }
}

/** Checks a timestamp anchor receipt offline (free, no network). Exit 0 receipt matches, 1 does not or unreadable, 2 usage. */
function runAuditVerifyAnchor(file: string, options: JsonOption & { tsaCa?: string }, deps: ConsoleCommandDeps): void {
  const io = sinks(deps);
  try {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { throw new UsageError(`Cannot read '${file}'.`); }
    const target = { dbPath: resolveOsecDbPath(deps.dbPath) };
    const trustAnchors = readTsaCa(options.tsaCa, deps);
    const check = verifyAnchorReceipt(text, id => auditHashAtId(id, target), trustAnchors === undefined ? {} : { trustAnchors });
    if (options.json) printJson(io, check);
    else if (check.ok) {
      io.out(`Anchor receipt matches: the TSA stamped chain head ${check.headHash} (row ${check.lastId}) at ${check.genTime}.`);
      io.out(check.liveLog === "match" ? "The live log has the same hash at that row." : "The live log was not compared (that row is no longer there, or the log is another one).");
      io.out("Checked: the token is a granted RFC 3161 response whose imprint is this head hash and whose nonce matches; its CMS signature verifies with the certificate inside the token, which may time-stamp (id-kp-timeStamping) and was valid at the stated time.");
      if (check.chain === "trusted") io.out(`The signer (${check.signer?.subject}) chains to the trust anchor you supplied. NOT checked: revocation, path length and name constraints.`);
      else io.out(`WARNING: chain UNTRUSTED. The signature was verified against the certificate embedded in the token only (${check.signer?.subject}, issued by ${check.signer?.issuer}), which anyone could have made. This does not show who the TSA is. Pass --tsa-ca <pem> (or set ZERO_AUDIT_TSA_CA) with your TSA's CA certificate to check the chain.`);
    } else io.out(`Anchor receipt NOT valid: ${check.reason}.`);
    io.exit(check.ok ? 0 : 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read the receipt.";
    io.err(options.json ? JSON.stringify({ error: message }) : `error: ${message}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

export interface AuditAnchorOptions { tsaUrl?: string; output?: string; tsaCa?: string }
export interface AuditAnchorDeps extends ConsoleCommandDeps { fetchImpl?: typeof fetch; now?: () => Date }

/**
 * Sends the audit chain head to an RFC 3161 time-stamp authority and stores the receipt. Needs the audit-anchor license.
 * No TSA is built in: pass --tsa-url or set ZERO_AUDIT_TSA_URL. The log is checked first; a broken chain is not anchored.
 */
export async function runAuditAnchor(options: AuditAnchorOptions, deps: AuditAnchorDeps = {}): Promise<void> {
  const io = sinks(deps);
  try {
    const refusal = auditAnchorRefusal();
    if (refusal) throw new UsageError(`${refusal} Checking a receipt (audit-verify --anchor) stays free.`);
    const tsaUrl = options.tsaUrl ?? (deps.env ?? process.env).ZERO_AUDIT_TSA_URL;
    if (!tsaUrl) throw new UsageError("No time-stamp authority: pass --tsa-url or set ZERO_AUDIT_TSA_URL. 0security has no default.");
    const report = verifyAuditLog({ dbPath: resolveOsecDbPath(deps.dbPath) });
    if (!report.ok) throw new Error(`The audit log chain is broken (${report.firstBreak?.reason}); not anchoring it.`);
    if (!report.headHash || report.lastId === null) throw new Error("The audit log has no chained events to anchor.");
    const trustAnchors = readTsaCa(options.tsaCa, deps);
    let receipt;
    try { receipt = await requestAnchor({ tsaUrl, ...(trustAnchors === undefined ? {} : { trustAnchors }), headHash: report.headHash, lastId: report.lastId, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.now ? { now: deps.now } : {}) }); }
    catch (error) { throw new UsageError(error instanceof Error ? error.message : "The time-stamp request failed."); }
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    if (options.output) {
      const fd = openSync(options.output, "wx", 0o644);
      try { writeSync(fd, text); } finally { closeSync(fd); }
      io.err(`Wrote the anchor receipt for row ${receipt.lastId} to ${options.output}. Check it offline with: 0security config audit-verify --anchor ${options.output}`);
    } else io.out(text.trimEnd());
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not anchor the audit log."}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

export interface AuditIngestOptions extends JsonOption { agent?: string; session?: string }
const INGEST_MAX_BYTES = 64 * 1024 * 1024;

/** Writes a JSONL agent trace (for example a redteam honeypot trace) into the audit chain as agent events. Free. Exit 0 ok, 1 failure, 2 usage. */
export function runAuditIngest(file: string, options: AuditIngestOptions, deps: ConsoleCommandDeps = {}): void {
  const io = sinks(deps);
  try {
    if (!options.agent) throw new UsageError("--agent <id> is required: the id that becomes the actor of these events.");
    let text: string;
    try {
      if (statSync(file).size > INGEST_MAX_BYTES) throw new UsageError(`'${file}' is larger than ${INGEST_MAX_BYTES / 1024 / 1024} MiB.`);
      text = readFileSync(file, "utf8");
    } catch (error) { throw error instanceof UsageError ? error : new UsageError(`Cannot read '${file}'.`); }
    const report = ingestAgentTrace(text, { agentId: options.agent, ...(options.session ? { sessionId: options.session } : {}) }, { dbPath: resolveOsecDbPath(deps.dbPath) });
    if (options.json) printJson(io, report);
    else {
      io.out(`Recorded ${report.ingested} agent event${report.ingested === 1 ? "" : "s"} in the audit chain as agent:${options.agent}. Payloads are not stored, only their hashes.`);
      for (const skip of report.skipped.slice(0, 20)) io.out(`Skipped line ${skip.line}: ${skip.reason}.`);
      if (report.skipped.length > 20) io.out(`${report.skipped.length - 20} more lines skipped.`);
      io.out("Ingesting the same file again records the events again.");
    }
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not ingest the trace."}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

/** Checks an export with proof or a retention archive offline. Exit 0 intact, 1 broken or unreadable. */
function runAuditVerifyFile(file: string, options: JsonOption, deps: ConsoleCommandDeps): void {
  const io = sinks(deps);
  try {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { throw new UsageError(`Cannot read '${file}'.`); }
    const report = checkAuditChainFile(text);
    let liveMatch: boolean | null = null;
    if (report.ok && report.lastId !== null) {
      const known = auditCheckpointHashAt(report.lastId, { dbPath: resolveOsecDbPath(deps.dbPath) });
      liveMatch = known === null ? null : known === report.headHash;
    }
    if (options.json) printJson(io, { ...report, linkedToLiveLog: liveMatch });
    else if (report.ok) {
      io.out(`Chain file intact: ${report.rows} chained event${report.rows === 1 ? "" : "s"}${report.firstId !== null ? `, ids ${report.firstId} to ${report.lastId}` : ""}.`);
      if (report.legacyRows) io.out(`${report.legacyRows} older event${report.legacyRows === 1 ? " was" : "s were"} written before the chain existed and cannot be verified.`);
      if (report.headHash) io.out(`Head hash: ${report.headHash}`);
      if (liveMatch === true) io.out(`The live log's rotation checkpoint at id ${report.lastId} has this head hash: the live log continues from this file.`);
      else if (liveMatch === false) io.out(`The live log has a rotation checkpoint at id ${report.lastId} with a different hash: this file is not what the log continued from.`);
      io.out("The file proves its own rows are consistent. It does not prove nothing was cut off the end: compare the head hash with a copy you kept elsewhere.");
    } else {
      const brk = report.firstBreak!;
      io.out(`Chain file BROKEN${brk.id === null ? "" : ` at event ${brk.id}`}: ${brk.reason}.`);
    }
    io.exit(report.ok && liveMatch !== false ? 0 : 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not read the file.";
    io.err(options.json ? JSON.stringify({ error: message }) : `error: ${message}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

export interface AuditPruneOptions { olderThan?: string; archive?: string; yes?: boolean }
export interface AuditPruneDeps extends ConsoleCommandDeps { now?: () => Date }

/**
 * Export-then-prune: writes the old events to an archive file, checks the archive, then removes them and leaves a chain
 * checkpoint so the rest of the log still verifies. Needs the retention license. Without --yes it only reports.
 */
export function runAuditPrune(options: AuditPruneOptions, deps: AuditPruneDeps = {}): void {
  const io = sinks(deps);
  try {
    // The paid part (license check, archive written and read back, then removal) is in enterprise/src/audit/chain.ts.
    let outcome;
    try {
      outcome = auditPrune(chainSource, { dbPath: resolveOsecDbPath(deps.dbPath) }, { ...options, parseTime: parseAuditTime, now: deps.now ?? (() => new Date()) });
    } catch (error) { throw asUsage(error); }
    if (outcome.kind === "nothing") { io.out(`No events older than ${outcome.cutoff}. Nothing to do.`); io.exit(0); return; }
    if (outcome.kind === "plan") {
      io.out(`Would write ${outcome.span} to ${outcome.archive} and remove them from the log. Run again with --yes to do it.`);
      io.exit(0);
      return;
    }
    const result = { pruned: outcome.pruned, throughId: outcome.throughId, throughHash: outcome.throughHash };
    io.out(`Archived ${result.pruned} event${result.pruned === 1 ? "" : "s"} to ${options.archive} and removed them from the log.`);
    if (result.throughHash) io.out(`Archive head hash: ${result.throughHash}. The log now continues from a rotation checkpoint at id ${result.throughId}.`);
    io.out("Keep the archive: it is the only copy of those events. Check it any time with: 0security config audit-verify --file <archive>");
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not prune the audit log."}`);
    io.exit(error instanceof UsageError ? 2 : 1);
  }
}

export interface SiemBackfillOptions { from?: string; sink?: string; db?: string }

/** `config siem-backfill`: asks the running server's SIEM push (ZERO_SIEM_CONFIG) to send history again from an audit id. */
export function runSiemBackfill(options: SiemBackfillOptions, deps: ConsoleCommandDeps & { dbPath?: string } = {}): void {
  const io = sinks(deps);
  const from = Number(options.from);
  if (!options.from || !Number.isSafeInteger(from) || from < 1) { io.err("error: --from <id> is required: the audit event id to start from (1 for everything still in the log)."); io.exit(2); return; }
  try {
    const result = requestBackfill(resolveOsecDbPath(options.db ?? deps.dbPath), from, options.sink);
    if (!result.ok) { io.err(`error: ${result.message}`); io.exit(2); return; }
    io.out(result.message);
    io.exit(0);
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : "Could not store the backfill request."}`);
    io.exit(1);
  }
}

export function registerAuditLogCommand(program: Command, deps: ConsoleCommandDeps = {}): void {
  program.command("audit-log").description("Show the local log of privileged actions (connections, settings, extensions)")
    .option("--q <text>", "Only events whose action, subject or actor contains this text")
    .option("--limit <n>", "Maximum events to show")
    .option("--before <id>", "Only events older than this id (pagination)")
    .option("--json", "Print JSON")
    .action((o: AuditLogOptions) => runAuditLog(o, deps));
  program.command("audit-export").description("Write the audit log as NDJSON, CEF or syslog lines for a SIEM (needs an enterprise license)")
    .option("--format <format>", "ndjson (default), cef or syslog")
    .option("--since <time>", "Only events at or after this time: a duration (24h, 7d) or a date")
    .option("--until <time>", "Only events before this time")
    .option("--limit <n>", "Keep only the newest n matching events")
    .option("--type <action...>", "Only these actions or action prefixes, for example extension (repeatable, or comma separated)")
    .option("-o, --output <file>", "Write to this file with owner-only permissions instead of stdout")
    .option("--follow", "Keep running and print new events as they are written (Ctrl+C stops)")
    .option("--with-proof", "Write NDJSON rows with their chain hashes and a trailer, checkable with audit-verify --file (needs an enterprise license)")
    .action((o: AuditExportOptions) => runAuditExport(o, deps));
  program.command("audit-verify").description("Check offline that the audit log was not edited, reordered or cut (hash chain)")
    .option("--file <file>", "Check an export made with --with-proof, or a retention archive, instead of the live log")
    .option("--anchor <receipt>", "Check a timestamp anchor receipt made by audit-anchor (offline, free): imprint, nonce and the TSA signature")
    .option("--tsa-ca <pem>", "With --anchor: PEM file of the CA certificate(s) you trust for time-stamping; the TSA must chain to it. Or set ZERO_AUDIT_TSA_CA. Without it the chain is reported untrusted")
    .option("--json", "Print JSON")
    .action((o: JsonOption & { file?: string; anchor?: string; tsaCa?: string }) => runAuditVerify(o, deps));
  program.command("audit-ingest").description("Record an agent trace (JSONL, for example a redteam honeypot trace) in the audit chain; payloads are stored as hashes only")
    .argument("<file>", "JSONL trace file")
    .requiredOption("--agent <id>", "Agent id that becomes the actor (agent:<id>)")
    .option("--session <id>", "Session id recorded on every event")
    .option("--json", "Print JSON")
    .action((file: string, o: AuditIngestOptions) => runAuditIngest(file, o, deps));
  program.command("audit-anchor").description("Get an RFC 3161 timestamp for the audit chain head from a time-stamp authority you name (needs an enterprise license)")
    .option("--tsa-url <url>", "The TSA endpoint (https). Or set ZERO_AUDIT_TSA_URL. There is no default")
    .option("--tsa-ca <pem>", "PEM file of the CA certificate(s) you trust for time-stamping; the response must chain to it. Or set ZERO_AUDIT_TSA_CA")
    .option("-o, --output <file>", "Write the receipt to this new file instead of stdout")
    .action((o: AuditAnchorOptions) => runAuditAnchor(o, deps));
  program.command("siem-backfill").description("Re-send the audit log from an event id to the SIEM sinks of the running server (ZERO_SIEM_CONFIG; needs an enterprise license)")
    .option("--from <id>", "First audit event id to send again (1 for everything still in the log)")
    .option("--sink <name>", "Only this sink from the SIEM config (default: every sink)")
    .option("--db <path>", "The server database, when it is not the default one (a team server keeps it under its team folder)")
    .action((o: SiemBackfillOptions) => runSiemBackfill(o, deps));
  program.command("audit-prune").description("Archive audit events older than a date to a file, then remove them (retention)")
    .option("--older-than <time>", "Events older than this: a duration (365d) or a date")
    .option("--archive <file>", "New file that receives the old events before they are removed")
    .option("--yes", "Do it. Without it the command only reports what it would remove")
    .action((o: AuditPruneOptions) => runAuditPrune(o, deps));
}
