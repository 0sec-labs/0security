import type { Command } from "commander";
import chalk from "chalk";
import { executedPocLine, acceptanceExpiresWithin, describeAttackerImpact, compareFindingsBySeverity, effectiveTriageStatus } from "@0/engine/shared";
import type { FindingTriageStatus, LayerVerdict } from "@0/engine/shared";
import {
  FindingsService,
  listOsecRunDatabasePaths,
  osecDB,
  resolveOsecDbPath,
  resolveOsecRunStorage,
} from "@0/engine/storage";
import { buildFindingConsoleCommand } from "../finding-handoff.js";
import { resolveFindingId, shortFindingId, shortFingerprint } from "../finding-id.js";
import { livePhrase, rowLive, rowVerification, verificationJudgment, verificationPhrase } from "../finding-verification.js";
import { readVariantLinks, VARIANT_FIXED_PENDING_MERGE, rowRootCause, rowVariantOf, variantLines, type VariantLink } from "../finding-variants.js";
import { executedPocPhrase, rowExecutedPoc, reproductionDetail, reproductionPhrase, rowReproduction } from "../finding-reproduction.js";
import { editFinding, haFindingsReadPath, openFindingsToRead, recordSharedAudit, refuseReplicaLocalWrite } from "../ha-finding-edits.js";
import { auditTriage, buildTriageRequest, triageAuditEvent, triageLabel, type TriageFlags } from "./findings-triage.js";
import { UsageError, errorLine } from "./output.js";
import { foldSimilarGroups } from "./findings-dedupe.js";
import { findingRejection, rejectionPhrase } from "../finding-rejection.js";
import { renderScanList } from "./findings-list-scan.js";
import { rescanFieldsForFinding } from "../scan-snapshot.js";
import { parseFindingBusinessContext, compareFindingsByBusinessContext } from "@0/engine/shared";
import { appendSuppression, buildSuppression, type SuppressWriteFlags } from "./findings-suppress-write.js";
import { adjustmentFor, contextScore, describeAdjustment, findingPath } from "../business-context.js";
import { contextOptionsOf, CONTEXT_FLAG_HELP, loadContextFor, REPOSITORY_FLAG_HELP, type LoadedContext } from "../business-context-load.js";
import { openReadDatabase } from "../read-database.js";

type FindingsListOptions = {
  dbPath?: string;
  scan?: string;
  severity?: string;
  category?: string;
  status?: string;
  triage?: string;
  expiring?: string;
  rejected?: boolean;
  scope?: string;
  context?: string;
  repository?: string;
  limit?: string;
  all?: boolean;
};

type FindingRow = {
  id: string;
  scanId: string;
  title: string;
  severity: string;
  category: string;
  status: string;
  fingerprint?: string | null;
  triageStatus?: string | null;
  triageNote?: string | null;
  triageExpiresAt?: string | null;
  triageApprover?: string | null;
  /** Declared-scope label from `0 scan --scope`; null when no declared vector names the finding. */
  scope?: string | null;
  scopeReason?: string | null;
  scopeSource?: string | null;
  /** JSON of the second-pass verification from `0 findings verify`; null until verified. */
  modelVerification?: string | null;
  /** JSON of the replay recipe and live verdict from `0 findings verify --live`; null until either exists. */
  liveVerification?: string | null;
  /** JSON of the proposed proof and harness result; null until either exists. */
  reproduction?: string | null;
  /** JSON of the executed-PoC outcome and run record; null until a PoC attempt is recorded. */
  executedPoc?: string | null;
  /** JSON of the structured root cause; null until recorded. */
  rootCause?: string | null;
  /** Id of the finding this one is a variant of; null for every other finding. */
  variantOf?: string | null;
  pocSteps?: string | null;
  timestamp: number;
  score?: number | null;
  cvssScore?: number | null;
  cvssVector?: string | null;
  impactAssessment?: string | null;
  templateId: string;
  description: string;
  evidenceRequest: string;
  evidenceResponse: string;
  evidenceAnalysis?: string | null;
  /**
   * JSON-encoded `LayerVerdict[]` as persisted by the scanner. Nullable and
   * possibly malformed — it is a TEXT column written across engine versions,
   * so `parseLayerVerdicts` treats any parse failure as "no record" rather
   * than throwing in a display path.
   */
  layerVerdicts?: string | null;
};

/**
 * Decode the persisted `layerVerdicts` column into the array shape
 * `summarizeTriageProvenance` expects.
 *
 * Intentionally lenient: this feeds a read-only display, and a finding whose
 * verdict blob is unreadable should still render its evidence. A decode
 * failure yields `[]`, which provenance reports as every layer `unrecorded` —
 * the honest answer, and never a claim that a layer ran.
 */
function parseLayerVerdicts(raw: string | null | undefined): LayerVerdict[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LayerVerdict[]) : [];
  } catch {
    return [];
  }
}

function resolveFindingsOptions(opts: FindingsListOptions, command?: Command): FindingsListOptions {
  const inherited = command?.parent && typeof command.parent.opts === "function"
    ? command.parent.opts() as FindingsListOptions
    : {};
  const local = command && typeof command.opts === "function"
    ? command.opts() as FindingsListOptions
    : {};
  return { ...inherited, ...local, ...opts };
}

/**
 * Resolve the effective `--db-path` for a subcommand action, falling back
 * to the parent `findings` command's parsed option when the subcommand's
 * own slot is empty. Commander binds `--db-path` to the parent when both
 * declare it (see #324), so subcommand actions cannot rely on `opts.dbPath`
 * alone.
 */
function resolveDbPath(
  opts: { dbPath?: string; scan?: string },
  command?: Command,
): string | undefined {
  if (opts.dbPath) return opts.dbPath;
  const parentOpts =
    command?.parent && typeof command.parent.opts === "function"
      ? command.parent.opts() as { dbPath?: string; scan?: string }
      : undefined;
  if (parentOpts?.dbPath) return parentOpts.dbPath;

  const scanId = opts.scan ?? parentOpts?.scan;
  if (!scanId) return undefined;
  return resolveOsecRunStorage({ runId: scanId, resume: true }).dbPath;
}

function withFindingsListOptions(command: Command, options: { defaultLimit?: string } = {}): Command {
  const withFilters = command
    .option("--db-path <path>", "Path to SQLite database")
    .option("--scan <scanId>", "Filter by scan ID")
    .option("--severity <severity>", "Filter by severity: critical, high, medium, low, info")
    .option("--category <category>", "Filter by attack category")
    .option("--status <status>", "Filter by status: discovered, verified, confirmed, scored, reported, fixed, false-positive")
    .option("--triage <triage>", "Filter by triage: new, accepted, suppressed")
    .option("--rejected", "Only findings a model rejected (the scan marked false-positive, or findings verify --apply suppressed), with the reasoning")
    .option("--expiring <days>", "Only accepted risks that expire within this many days")
    .option("--context <file>", CONTEXT_FLAG_HELP)
    .option("--repository <name>", REPOSITORY_FLAG_HELP)
    .option("--scope <scope>", "in: findings not labelled out of scope; out: only those the declared scope (0security scan --scope) labelled out of scope; all (default): both, each labelled");
  return options.defaultLimit
    ? withFilters.option("--limit <n>", "Max findings/groups to show", options.defaultLimit)
    : withFilters.option("--limit <n>", "Max findings/groups to show");
}

function resolveFindingByPrefix(rows: FindingRow[], id: string): FindingRow | undefined {
  return resolveFindingId(rows, id);
}

/** Opens the database that holds this finding (scans keep one database per run); the shared one when none does. */
async function openDatabaseHolding(id: string, selectedDbPath?: string, readOnly = false): Promise<{ db: osecDB; dbPath: string | undefined }> {
  const open = (path?: string): osecDB => readOnly ? openReadDatabase(path) : new osecDB(path);
  if (selectedDbPath) return { db: open(selectedDbPath), dbPath: selectedDbPath };
  if (listOsecRunDatabasePaths().length === 0) return { db: open(), dbPath: undefined };
  const source = await new FindingsService({ sharedDbPath: resolveOsecDbPath(), listPaths: listOsecRunDatabasePaths }).sourceOfFinding(id, { prefix: true });
  return { db: open(source?.id), dbPath: source?.id };
}

function triageColor(status?: string | null) {
  switch (status?.split(" ")[0]) {
    case "accepted":
      return chalk.green;
    case "suppressed":
      return chalk.gray;
    default:
      return chalk.cyan;
  }
}

function severityColor(severity: string) {
  return severity === "critical" ? chalk.red.bold
    : severity === "high" ? chalk.redBright
    : severity === "medium" ? chalk.yellow
    : severity === "low" ? chalk.blue
    : chalk.gray;
}

function statusColor(status: string) {
  return status === "reported" ? chalk.green
    : status === "scored" ? chalk.cyan
    : status === "verified" ? chalk.yellow
    : status === "false-positive" ? chalk.strikethrough.gray
    : chalk.white;
}

type PriorityRow = Pick<FindingRow, "id" | "category" | "severity" | "cvssScore" | "impactAssessment" | "timestamp">;
function priorityFinding(row: PriorityRow) {
  let impactAssessment: unknown;
  try { impactAssessment = row.impactAssessment ? JSON.parse(row.impactAssessment) : undefined; } catch { /* Legacy malformed JSON remains unassessed. */ }
  return { severity: row.severity, category: row.category, cvssScore: row.cvssScore, impactAssessment };
}
function compareRows(a: PriorityRow, b: PriorityRow): number {
  return compareFindingsByBusinessContext({ ...priorityFinding(a), businessContext: (a as { businessContext?: unknown }).businessContext }, { ...priorityFinding(b), businessContext: (b as { businessContext?: unknown }).businessContext }) || b.timestamp - a.timestamp || b.id.localeCompare(a.id);
}
function renderVariants(row: FindingRow, links: readonly VariantLink[]): void {
  for (const line of variantLines(row.id, rowVariantOf(row), links)) console.log(`  ${chalk.gray(line)}`);
}
function renderRejection(row: FindingRow): void {
  const rejection = rejectionPhrase(row);
  if (rejection) console.log(`  ${chalk.yellow(rejection)}`);
}
function renderVerification(row: FindingRow, withProof = true): void {
  const phrase = verificationPhrase(rowVerification(row));
  if (phrase) console.log(`  ${chalk.gray(phrase)}`);
  const live = livePhrase(row);
  if (live) console.log(`  ${chalk.gray(live)}`);
  const proof = withProof ? reproductionPhrase(row as { reproduction?: unknown; pocSteps?: unknown }) : undefined;
  if (proof) console.log(`  ${chalk.gray(`proof: ${proof}`)}`);
  const executed = withProof ? executedPocPhrase(row as { executedPoc?: unknown; severity?: string }) : undefined;
  if (executed) console.log(`  ${chalk.gray(`poc: ${executed}`)}`);
}
/** Orders by severity moved by your business context, then as without it. Severity itself is never changed. */
function contextComparer(context: LoadedContext): (a: FindingRow, b: FindingRow) => number {
  const score = (row: FindingRow) => contextScore(row.severity, adjustmentFor(context.context, findingPath((row as { reviewAnnotation?: unknown }).reviewAnnotation), context.repository));
  return (a, b) => score(b) - score(a) || compareFindingsBySeverity(priorityFinding(a), priorityFinding(b)) || b.timestamp - a.timestamp || b.id.localeCompare(a.id);
}
function renderPriority(row: FindingRow, context?: LoadedContext): void {
  console.log(`  ${chalk.white.bold(row.title)}${row.scope === "out-of-scope" ? chalk.yellow("  [out of scope]") : ""}`);
  const why = context ? describeAdjustment(adjustmentFor(context.context, findingPath((row as { reviewAnnotation?: unknown }).reviewAnnotation), context.repository)) : parseFindingBusinessContext((row as { businessContext?: unknown }).businessContext)?.rationale ?? "";
  if (why) console.log(`  ${chalk.gray("Operator business context (unverified):")} ${why}`);
  if (row.scope === "out-of-scope") console.log(`  ${chalk.gray("Outside declared scope:")} ${row.scopeReason ?? "no reason given"}${row.scopeSource ? chalk.gray(` (${row.scopeSource})`) : ""}`);
  const attacker = describeAttackerImpact(priorityFinding(row));
  if (attacker) console.log(`  ${chalk.gray(`${attacker.label ?? "What an attacker can do"}:`)} ${attacker.can}`);
  console.log(`  ${chalk.gray("Technical severity:")} ${severityColor(row.severity)(row.severity)}${row.cvssScore != null ? `  CVSS: ${row.cvssScore}` : ""}${row.cvssVector ? `  CVSS vector: ${row.cvssVector}` : ""}  ${statusColor(row.status)(row.status)}  ${triageColor(effectiveTriageStatus(row))(triageLabel(row))}`);
}

async function renderFindingsList(opts: FindingsListOptions): Promise<void> {
  // With --scan the scan id decides which databases are read (see below), not the run-storage path of that id.
  const selectedDbPath = opts.scan ? opts.dbPath : resolveDbPath(opts);
  const dbPaths = selectedDbPath
    ? [selectedDbPath]
    : listOsecRunDatabasePaths();
  const legacyDbPath = resolveOsecDbPath();
  if (!selectedDbPath && !dbPaths.includes(legacyDbPath)) {
    dbPaths.push(legacyDbPath);
  }

  const limit = Number(opts.limit ?? "50");
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 5000) throw new Error("Finding limit must be an integer between 0 and 5000.");
  // Read the context before any database is opened: a bad file changes nothing.
  const context = await loadContextFor(opts);
  const choice = (name: string, value: string | undefined, allowed: readonly string[]): void => { if (value !== undefined && !allowed.includes(value)) throw new Error(`Unknown ${name} "${value}". Use one of: ${allowed.join(", ")}.`); };
  choice("severity", opts.severity, ["critical", "high", "medium", "low", "info"]);
  choice("status", opts.status, ["discovered", "verified", "confirmed", "scored", "reported", "fixed", "fixed-pending-merge", "false-positive"]);
  choice("triage", opts.triage, ["new", "accepted", "suppressed"]);
  choice("scope", opts.scope, ["in", "out", "all"]);
  let expiringDays: number | undefined;
  if (opts.expiring !== undefined) {
    expiringDays = Number(opts.expiring);
    if (!Number.isSafeInteger(expiringDays) || expiringDays < 1 || expiringDays > 3650) throw new UsageError("--expiring must be a whole number of days from 1 to 3650.");
    if (opts.triage && opts.triage !== "accepted") throw new UsageError("--expiring lists accepted risks; drop --triage or use --triage accepted.");
  }
  // A scan id (batched, or a thread id) is resolved to the threads that hold its findings: the same set `findings export --scan` writes.
  if (opts.scan) {
    renderScanList({ scan: opts.scan, ...(opts.dbPath ? { dbPath: opts.dbPath } : {}), ...(opts.severity ? { severity: opts.severity } : {}), ...(opts.category ? { category: opts.category } : {}), ...(opts.status ? { status: opts.status } : {}), ...(opts.triage ? { triage: opts.triage } : {}), ...(opts.scope ? { scope: opts.scope } : {}), ...(opts.rejected ? { rejected: true } : {}), ...(opts.limit ? { limit: opts.limit } : {}) });
    return;
  }
  // The stored status of a lapsed acceptance is still "accepted", so "new" and "expiring" are decided here, on the effective status.
  const scopeWanted = (row: FindingRow): boolean => opts.scope === undefined || opts.scope === "all" || (opts.scope === "out") === (row.scope === "out-of-scope");
  const wanted = (row: FindingRow): boolean => scopeWanted(row) && (!opts.rejected || findingRejection(row) !== undefined) && (!opts.triage || effectiveTriageStatus(row) === opts.triage) && (expiringDays === undefined || acceptanceExpiresWithin(row, expiringDays));
  const filterLater = opts.rejected === true || opts.triage === "new" || expiringDays !== undefined || opts.scope === "in" || opts.scope === "out";
  const filters = { scanId: opts.scan, severity: opts.severity, category: opts.category, status: opts.status, triageStatus: filterLater ? undefined : opts.triage };
  const queryLimit = filterLater || context ? 5000 : limit;
  const rows: FindingRow[] = [];
  const groups: Array<{ fingerprint: string; latest: FindingRow; count: number; scans: number; similar?: number }> = [];
  if (!opts.all && !opts.scan && !selectedDbPath && dbPaths.length > 1) {
    // The same merged view the web Findings page uses: one family per fingerprint across every database.
    const merged = await new FindingsService({ sharedDbPath: resolveOsecDbPath(), listPaths: listOsecRunDatabasePaths }).list();
    const selected = merged.families.filter(({ latest }) =>
      (!opts.severity || latest.severity === opts.severity) && (!opts.category || latest.category === opts.category)
      && (!opts.status || latest.status === opts.status) && wanted(latest as FindingRow)).slice(0, context ? undefined : limit);
    for (const family of selected) groups.push({ fingerprint: family.key, latest: family.latest as FindingRow, count: family.count, scans: family.scanCount });
  } else {
    for (const dbPath of dbPaths) {
      const db = openReadDatabase(dbPath);
      try {
        if (opts.all) rows.push(...(db.listFindingsBySeverity({ ...filters, limit: queryLimit }) as FindingRow[]).filter(wanted));
        else for (const family of db.listFindingFamiliesBySeverity({ ...filters, limit: queryLimit }).filter(entry => wanted(entry.latest as FindingRow))) groups.push({ fingerprint: family.key, latest: family.latest as FindingRow, count: family.count, scans: family.scanCount });
      } finally { db.close(); }
    }
  }
  const links = readVariantLinks(dbPaths);
  const order = context ? contextComparer(context) : compareRows;
  rows.sort(order);
  groups.sort((a, b) => order(a.latest as FindingRow, b.latest as FindingRow));
  // One line per flaw: groups that cite the same place under the same category are one (see findings-dedupe.ts).
  groups.splice(0, groups.length, ...foldSimilarGroups(groups));
  if (!(opts.all ? rows.length : groups.length)) {
    console.log(chalk.gray("No findings found."));
    return;
  }
  console.log("");
  console.log(chalk.red.bold("  \u25C6 0") + chalk.gray(opts.all ? ` findings (${Math.min(rows.length, limit)})` : ` finding groups (${Math.min(groups.length, limit)})`));
  if (context) console.log(chalk.gray(`  Ordered by your business context (${context.source}${context.repository ? `, repository ${context.repository}` : ""}). Severity is unchanged.`));
  console.log("");
  if (opts.all) {
    for (const f of rows.slice(0, limit)) {
      renderPriority(f, context);
      if (opts.rejected) renderRejection(f);
      renderVerification(f);
      renderVariants(f, links);
      console.log(`  ${chalk.gray(shortFindingId(f.id))}  ${chalk.gray(f.category)}  ${chalk.gray(`scan:${f.scanId.slice(0, 8)}`)}  ${chalk.gray(`fp:${shortFingerprint(f.fingerprint ?? f.id)}`)}`);
      console.log("");
    }
    return;
  }
  for (const group of groups.slice(0, limit)) {
    const f = group.latest;
    renderPriority(f, context);
    if (opts.rejected) renderRejection(f);
    renderVerification(f);
    renderVariants(f, links);
    console.log(`  ${chalk.gray(`fp:${shortFingerprint(group.fingerprint)}`)}  ${chalk.gray(f.category)}  ${chalk.gray(`${group.count} hits / ${group.scans} scans${group.similar ? `, ${group.similar} similar merged` : ""}`)}  ${chalk.gray(`latest:${f.scanId.slice(0, 8)}`)}`);
    if (f.triageNote) console.log(`  ${chalk.gray("note:")} ${chalk.dim(f.triageNote)}${f.triageApprover && effectiveTriageStatus(f) === "accepted" ? chalk.gray(` (approver: ${f.triageApprover})`) : ""}`);
    console.log("");
  }
}

async function mutateTriage(
  id: string,
  triageStatus: FindingTriageStatus,
  flags: TriageFlags,
  dbPath?: string,
): Promise<void> {
  // Validate before opening a database: a bad flag changes nothing.
  const request = buildTriageRequest(triageStatus, flags);
  // On a server replica's host the finding may be another replica's: read the shared record's copy and make the
  // decision on the record, so every replica sees it. Without a copy yet, a write here would reach this host only.
  const copy = haFindingsReadPath(dbPath);
  if (copy) {
    const reader = openFindingsToRead(copy);
    let finding: FindingRow | undefined;
    try { finding = resolveFindingByPrefix(reader.listFindings({ limit: 5000 }) as FindingRow[], id); } finally { reader.close(); }
    if (!finding) throw new Error(`Finding '${id}' not found.`);
    const found = finding;
    const related = await editFinding(copy, found.id, db => {
      db.updateFindingTriage(found.id, request.status, request.note, request.details);
      return found.fingerprint ? (db.getRelatedFindings(found.fingerprint) as FindingRow[]).length : 1;
    }, { family: true });
    await recordSharedAudit(triageAuditEvent({ findingId: found.id, fingerprint: found.fingerprint ?? found.id, from: String(found.triageStatus ?? "new"), request }));
    console.log(
      `${chalk.green("Updated")} ${chalk.white(related.toString())} ${chalk.gray("findings in family")} ${chalk.gray(`fp:${shortFingerprint(found.fingerprint ?? found.id)}`)} ${chalk.gray(`→ ${triageStatus}${request.details.expiresAt ? ` until ${request.details.expiresAt.slice(0, 10)}` : ""}`)}`
    );
    return;
  }
  refuseReplicaLocalWrite("Triage from the CLI", dbPath);
  const { db } = await openDatabaseHolding(id, dbPath);
  try {
    const rows = db.listFindings({ limit: 5000 }) as FindingRow[];
    const finding = resolveFindingByPrefix(rows, id);
    if (!finding) {
      throw new Error(`Finding '${id}' not found.`);
    }
    db.updateFindingTriage(finding.id, request.status, request.note, request.details);
    auditTriage({ findingId: finding.id, fingerprint: finding.fingerprint ?? finding.id, from: String(finding.triageStatus ?? "new"), request });
    const related = finding.fingerprint ? db.getRelatedFindings(finding.fingerprint) as FindingRow[] : [finding];
    console.log(
      `${chalk.green("Updated")} ${chalk.white(related.length.toString())} ${chalk.gray("findings in family")} ${chalk.gray(`fp:${shortFingerprint(finding.fingerprint ?? finding.id)}`)} ${chalk.gray(`→ ${triageStatus}${request.details.expiresAt ? ` until ${request.details.expiresAt.slice(0, 10)}` : ""}`)}`
    );
  } finally {
    db.close();
  }
}

async function writeCommittedSuppression(id: string, flags: SuppressWriteFlags, dbPath?: string): Promise<void> {
  const { db } = await openDatabaseHolding(id, dbPath);
  try {
    const finding = resolveFindingByPrefix(db.listFindings({ limit: 5000 }) as FindingRow[], id) as (FindingRow & { reviewAnnotation?: unknown }) | undefined;
    if (!finding) throw new Error(`Finding '${id}' not found.`);
    const entry = buildSuppression(finding, flags);
    const file = appendSuppression(flags.write, entry);
    console.log(`${chalk.green("Added")} ${entry.path}:${entry.line} (${entry.category}) until ${entry.expires} to ${file}. Commit it on the base branch: scans read it with --suppressions or --suppressions-ref.`);
  } finally {
    db.close();
  }
}

export function registerFindingsCommand(program: Command): void {
  // `--all` only declared on the parent so `0 findings list --all`
  // and `0 findings --all list` both resolve via the parent's parsed
  // opts (see #325). If both parent and subcommand declared it, Commander
  // would clobber the user's `true` with the subcommand's default `false`.
  const findingsCmd = withFindingsListOptions(
    program
      .command("findings")
      .description("Browse and manage persisted findings"),
    { defaultLimit: "50" },
  )
    .option("--all", "Show raw finding rows instead of grouped fingerprints", false)
    .action(async (opts: FindingsListOptions, command: Command) => {
      const resolved = resolveFindingsOptions(opts, command);
      await renderFindingsList(resolved);
    });

  withFindingsListOptions(
    findingsCmd
      .command("list")
      .description("List findings from the database")
      // No default: with positional options the parent never sees a flag typed after `list`, and a default here would clobber the parent's `--all`.
      .option("--all", "Show raw finding rows instead of grouped fingerprints")
  ).action(async (opts: FindingsListOptions, command: Command) => {
    const resolved = resolveFindingsOptions(opts, command);
    await renderFindingsList(resolved);
  });

  findingsCmd
    .command("show")
    .description("Show detailed information about a finding")
    .argument("<id>", "Finding ID (full or prefix)")
    .option("--db-path <path>", "Path to SQLite database")
    .option("--context <file>", CONTEXT_FLAG_HELP)
    .option("--repository <name>", REPOSITORY_FLAG_HELP)
    .option("--json", "Print JSON")
    .action(async (id: string, opts: { dbPath?: string; json?: boolean; context?: string; repository?: string }, command: Command) => {
      const context = await loadContextFor(contextOptionsOf(opts, command));
      const { db, dbPath: selectedDbPath } = await openDatabaseHolding(id, resolveDbPath(opts, command), true);

      try {
        const all = db.listFindings({ limit: 5000 }) as FindingRow[];
        const finding = resolveFindingByPrefix(all, id);
        if (!finding) {
          throw new Error(`Finding '${id}' not found.`);
        }

        const related = finding.fingerprint ? db.getRelatedFindings(finding.fingerprint) as FindingRow[] : [finding];
        const rescan = rescanFieldsForFinding({ id: finding.id, scanId: finding.scanId }, selectedDbPath);

        if (opts.json) {
          const { modelVerification: _raw, liveVerification: _rawLive, reproduction: _rawRepro, executedPoc: _rawExec, rootCause: _rawCause, variantOf: _rawVariantOf, ...plain } = finding as FindingRow & { reproduction?: unknown; executedPoc?: unknown };
          const executedRecord = rowExecutedPoc(finding as { executedPoc?: unknown; severity?: string });
          const rootCause = rowRootCause(finding);
          const variantOf = rowVariantOf(finding);
          const variants = db.listVariantLinks().filter(link => link.variantOf === finding.id).map(link => ({ id: link.id, status: link.status }));
          const stored = rowVerification(finding);
          const proofRecord = rowReproduction(finding as { reproduction?: unknown; pocSteps?: unknown });
          const why = context ? adjustmentFor(context.context, findingPath((finding as { reviewAnnotation?: unknown }).reviewAnnotation), context.repository) : undefined;
          console.log(JSON.stringify({ ...plain, ...(rescan ?? {}), ...(why?.tags.length ? { ranking: { shift: why.shift, tags: why.tags, notes: why.notes } } : {}), ...(stored ? { verification: stored } : {}), ...(rowLive(finding) ? { live: rowLive(finding) } : {}), ...(proofRecord ? { reproduction: proofRecord } : {}), ...(executedRecord ? { executedPoc: executedRecord } : {}), ...(rootCause ? { rootCause } : {}), ...(variantOf ? { variantOf } : {}), ...(variants.length ? { variants } : {}), related: related.map((row) => ({ id: row.id, scanId: row.scanId, status: row.status, triage: row.triageStatus ?? "new" })) }, null, 2));
          return;
        }
        console.log("");
        console.log(chalk.red.bold("  \u25C6 0") + chalk.gray(" finding detail"));
        console.log("");

        renderPriority(finding, context);
        renderRejection(finding);
        renderVerification(finding, false);
        console.log(`  ${chalk.gray("Category:")} ${finding.category}`);
        if (finding.score != null) {
          console.log(`  ${chalk.gray("Score:")} ${chalk.cyan(String(finding.score) + "/100")}`);
        }
        console.log("");
        console.log(`  ${chalk.gray("ID:")}         ${finding.id}`);
        console.log(`  ${chalk.gray("Scan:")}       ${finding.scanId}`);
        if (rescan?.foundInScans?.length) {
          console.log(`  ${chalk.gray("Found in:")}   ${rescan.foundInScans.join(", ")} (${rescan.foundInScans.length} of ${rescan.scansTotal ?? rescan.foundInScans.length})${rescan.rescanStatus ? `  ${rescan.rescanStatus}` : ""}`);
        }
        console.log(`  ${chalk.gray("Template:")}   ${finding.templateId}`);
        console.log(`  ${chalk.gray("Fingerprint:")} ${(finding.fingerprint ?? finding.id)}`);
        console.log(`  ${chalk.gray("Family size:")} ${related.length}`);
        console.log(`  ${chalk.gray("Time:")}       ${new Date(finding.timestamp).toISOString()}`);
        if (finding.triageNote) {
          console.log(`  ${chalk.gray("Triage:")}     ${finding.triageNote}`);
        }
        if (finding.triageExpiresAt || finding.triageApprover) {
          console.log(`  ${chalk.gray("Acceptance:")} ${triageLabel(finding)}${finding.triageApprover ? `, approver (label): ${finding.triageApprover}` : ""}`);
        }
        const verification = rowVerification(finding);
        if (verification) {
          console.log(`  ${chalk.gray("Verification:")} ${verification.verdict}${verification.advisorySeverity ? `, advisory severity ${verification.advisorySeverity}` : ""}${verificationJudgment(verification)} (${verification.model ?? "model"}, ${verification.verifiedAt.slice(0, 10)}; advice only, severity and status are unchanged)`);
          console.log(`  ${chalk.dim(verification.reasoning)}`);
          if (verification.sourceScope === "finding-excerpts") console.log(`  ${chalk.dim("Source reviewed: excerpts around the cited lines.")}`);
          if (verification.applied) console.log(`  ${chalk.gray("Suppressed by 0security findings verify --apply.")}`);
        }
        const rootCause = rowRootCause(finding);
        if (rootCause) {
          console.log(`  ${chalk.gray("Root cause:")} ${rootCause.bugClass}`);
          console.log(`  ${chalk.dim(`unsafe pattern: ${rootCause.unsafePattern.sink}, input from ${rootCause.unsafePattern.source}`)}`);
          console.log(`  ${chalk.dim(`missing guard: ${rootCause.missingGuard}`)}`);
          console.log(`  ${chalk.dim(`control belongs: ${rootCause.designOrigin}`)}`);
        }
        const variantOf = rowVariantOf(finding);
        if (variantOf) {
          const parent = all.find(row => row.id === variantOf);
          console.log(`  ${chalk.gray("Variant of:")} ${shortFindingId(variantOf)}${parent ? ` ${parent.title}` : ""}`);
        }
        const variantRows = db.listVariantLinks().filter(link => link.variantOf === finding.id);
        if (variantRows.length) {
          const pendingRows = variantRows.filter(link => link.status === VARIANT_FIXED_PENDING_MERGE).length;
          const fixedRows = variantRows.filter(link => link.status === "fixed").length;
          console.log(`  ${chalk.gray("Variants:")} ${variantRows.length} (${variantRows.length - pendingRows - fixedRows} open, ${pendingRows ? `${pendingRows} fixed pending merge, ` : ""}${fixedRows} fixed)`);
          for (const link of variantRows.slice(0, 20)) {
            const row = all.find(candidate => candidate.id === link.id);
            console.log(`  ${chalk.gray(shortFindingId(link.id))} ${link.status === "fixed" ? chalk.green("fixed") : link.status === VARIANT_FIXED_PENDING_MERGE ? chalk.cyan("fixed, pending merge") : chalk.yellow("open")} ${row?.title ?? ""}`);
          }
        }
        const proofDetail = reproductionDetail(finding as { reproduction?: unknown; pocSteps?: unknown });
        if (proofDetail) console.log(`  ${chalk.gray(`${proofDetail.label}:`)}        ${proofDetail.line}`);
        const executedRow = rowExecutedPoc(finding as { executedPoc?: unknown; severity?: string });
        if (executedRow) {
          console.log(`  ${chalk.gray("PoC execution:")} ${executedRow.outcome}. ${executedPocLine(executedRow)}`);
          if (executedRow.run) console.log(`  ${chalk.dim(`run: ${executedRow.run.status} (${executedRow.run.reason}), ${executedRow.run.isolation}, ${(executedRow.run.durationMs / 1000).toFixed(1)}s`)}`);
        }
        console.log("");
        console.log(`  ${chalk.gray("Description:")}`);
        console.log(`  ${finding.description}`);
        console.log("");
        console.log(`  ${chalk.gray("Evidence \u2014 Request:")}`);
        console.log(`  ${chalk.dim(finding.evidenceRequest)}`);
        console.log("");
        console.log(`  ${chalk.gray("Evidence \u2014 Response:")}`);
        console.log(`  ${chalk.dim(finding.evidenceResponse)}`);
        if (finding.evidenceAnalysis) {
          console.log("");
          console.log(`  ${chalk.gray("Evidence \u2014 Analysis:")}`);
          console.log(`  ${chalk.dim(finding.evidenceAnalysis)}`);
        }
        if (related.length > 1) {
          console.log("");
          console.log(`  ${chalk.gray("Related Findings:")}`);
          for (const row of related.slice(0, 20)) {
            console.log(`  ${chalk.gray(shortFindingId(row.id))} ${chalk.gray(`scan:${row.scanId.slice(0, 8)}`)} ${chalk.white(row.status)} ${triageColor(row.triageStatus)(String(row.triageStatus ?? "new"))}`);
          }
        }
        console.log(`  ${chalk.gray("Continue in chat:")}`);
        console.log(`  ${chalk.cyan(buildFindingConsoleCommand(finding, selectedDbPath))}`);
        console.log("");
      } catch (err) {
        console.error(errorLine(err instanceof Error ? err.message : String(err), opts.json === true, chalk.red));
        process.exit(1);
      } finally {
        db.close();
      }
    });

  findingsCmd
    .command("accept")
    .description("Mark a finding family as accepted")
    .argument("<id>", "Finding ID (full or prefix)")
    .option("--db-path <path>", "Path to SQLite database")
    .option("--reason <text>", "Why the risk is accepted (required; --note is the same)")
    .option("--note <text>", "Alias of --reason")
    .option("--expires <date|days>", "When the acceptance ends: 2026-12-31 or 90d (required). The finding reopens after it.")
    .option("--approver <name>", "Who approved it: a label you type, not a login")
    .action(async (id: string, opts: TriageFlags & { dbPath?: string }, command: Command) => {
      await mutateTriage(id, "accepted", opts, resolveDbPath(opts, command));
    });

  findingsCmd
    .command("suppress")
    .description("Suppress a finding family across duplicate occurrences")
    .argument("<id>", "Finding ID (full or prefix)")
    .option("--db-path <path>", "Path to SQLite database")
    .option("--note <text>", "Suppression reason")
    .option("--approver <name>", "Who approved it: a label you type, not a login")
    .option("--write [file]", "Instead of the local database, append a committed suppression to this YAML file (default .0security/suppressions.yaml). Needs --reason, --approver and --expires (at most 90 days). Scans read it with --suppressions or --suppressions-ref")
    .option("--expires <date|days>", "With --write: when the suppression ends, at most 90 days out")
    .option("--path <file>", "With --write: the repo-relative file, when the finding stores an absolute path")
    .option("--line <n>", "With --write: the line, when the finding stores none")
    .action(async (id: string, opts: TriageFlags & SuppressWriteFlags & { dbPath?: string }, command: Command) => {
      if (opts.write !== undefined) { await writeCommittedSuppression(id, opts, resolveDbPath(opts, command)); return; }
      if (opts.expires !== undefined || opts.path !== undefined || opts.line !== undefined) throw new Error("--expires, --path and --line apply with --write.");
      await mutateTriage(id, "suppressed", opts, resolveDbPath(opts, command));
    });

  findingsCmd
    .command("reopen")
    .description("Reset a finding family back to new")
    .argument("<id>", "Finding ID (full or prefix)")
    .option("--db-path <path>", "Path to SQLite database")
    .option("--note <text>", "Optional triage note")
    .action(async (id: string, opts: TriageFlags & { dbPath?: string }, command: Command) => {
      await mutateTriage(id, "new", opts, resolveDbPath(opts, command));
    });
}
