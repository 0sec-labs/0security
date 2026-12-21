/**
 * `0 findings list --scan <id>`: the findings of one scan, the same set `findings export --scan` writes. A batched scan keeps
 * its findings under the threads of its batches, so the scan id is resolved to those threads and their findings are merged
 * (the same flaw once) before they are listed. The totals line is the one every other output states.
 */
import { statusMatches } from "./findings-filter-values.js";
import chalk from "chalk";
import { effectiveTriageStatus, totalsLine, type Finding } from "@0/engine/shared";
import { findingRejection, rejectionPhrase } from "../finding-rejection.js";
import { shortFindingId } from "../finding-id.js";
import { loadScanSnapshot } from "../scan-snapshot.js";
import { UnknownScanError } from "../scan-ref.js";
import { UsageError } from "./output.js";

export interface ScanListOptions { scan: string; dbPath?: string; severity?: string; category?: string; status?: string; triage?: string; scope?: string; rejected?: boolean; limit?: string }

const RANK = ["critical", "high", "medium", "low", "info"];
const rank = (severity: string): number => { const index = RANK.indexOf(severity); return index < 0 ? RANK.length : index; };

/** The findings the options ask for, most severe first; the filters narrow the list, the totals line always states the whole scan. */
export function scanFindingsFor(findings: readonly Finding[], options: ScanListOptions): Finding[] {
  return findings
    .filter(finding => (!options.severity || finding.severity === options.severity) && (!options.category || finding.category === options.category) && statusMatches(options.status, finding.status)
      && (!options.rejected || findingRejection(finding) !== undefined)
      && (!options.triage || effectiveTriageStatus(finding) === options.triage)
      && (options.scope === undefined || options.scope === "all" || (options.scope === "out") === (finding.scope === "out-of-scope")))
    .sort((a, b) => rank(a.severity) - rank(b.severity) || a.title.localeCompare(b.title));
}

export function renderScanList(options: ScanListOptions): void {
  let loaded;
  try { loaded = loadScanSnapshot(options.scan, options.dbPath ? { dbPath: options.dbPath } : {}); }
  catch (error) { if (error instanceof UnknownScanError) throw new UsageError(error.message); throw error; }
  const limit = Number(options.limit ?? "50");
  const all = scanFindingsFor(loaded.report.findings, options);
  const shown = all.slice(0, limit);
  console.log("");
  console.log(chalk.red.bold("  ◆ 0") + chalk.gray(` findings of scan ${loaded.scanId ?? options.scan} (${shown.length}${all.length > shown.length ? ` of ${all.length}` : ""})`));
  console.log(chalk.gray(`  ${totalsLine(loaded.totals)}`));
  console.log("");
  if (!all.length) { console.log(chalk.gray("No findings found.")); return; }
  const colour = (severity: string) => severity === "critical" ? chalk.red.bold : severity === "high" ? chalk.redBright : severity === "medium" ? chalk.yellow : severity === "low" ? chalk.blue : chalk.gray;
  for (const finding of shown) {
    console.log(`  ${chalk.white.bold(finding.title)}${finding.scope === "out-of-scope" ? chalk.yellow("  [out of scope]") : ""}`);
    console.log(`  ${chalk.gray("Technical severity:")} ${colour(finding.severity)(finding.severity)}  ${finding.status}${effectiveTriageStatus(finding) === "new" ? "" : `  ${effectiveTriageStatus(finding)}`}`);
    const rejection = options.rejected ? rejectionPhrase(finding) : undefined;
    if (rejection) console.log(`  ${chalk.yellow(rejection)}`);
    const place = finding.reviewAnnotation;
    console.log(`  ${chalk.gray(shortFindingId(finding.id))}  ${chalk.gray(finding.category)}${place ? `  ${chalk.gray(`${place.path}:${place.startLine}`)}` : chalk.gray("  no file and line")}`);
    if (finding.mergedFrom?.length) console.log(`  ${chalk.gray(`also reported as: ${finding.mergedFrom.map(item => `${shortFindingId(item.id)} ${item.title}`).join("; ")}`)}`);
    if (finding.foundInScans?.length) {
      console.log(`  ${chalk.gray(`found in scans: ${finding.foundInScans.join(", ")} (${finding.foundInScans.length} of ${finding.scansTotal ?? finding.foundInScans.length})`)}${finding.rescanStatus ? chalk.gray(`  ${finding.rescanStatus}`) : ""}`);
    }
    console.log("");
  }
  if (all.length > shown.length) console.log(chalk.gray(`  ${all.length - shown.length} more; raise --limit to list them.`));
}
