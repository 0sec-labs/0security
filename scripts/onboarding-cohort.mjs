/**
 * Offline analysis of existing first_run and scan_finished events. No collection or network.
 * Input is a JSON array on stdin, plus the export cutoff as an ISO timestamp argument.
 * Include complete histories through that cutoff. Counts are per install, never per person.
 * A completion is a proxy for recovery: it may use another provider or require no model.
 * CI is excluded. Internal non-CI installs cannot be distinguished by this schema.
 */
import { readFileSync } from "node:fs";

const DAY = 86_400_000;
const blockers = ["no_model", "provider_auth", "provider_invalid_request"];

export function onboardingCohort(events, cutoff) {
  const end = Date.parse(cutoff);
  if (!Number.isFinite(end) || !Array.isArray(events)) throw new Error("Expected an event array and an ISO cutoff.");
  const histories = new Map();
  for (const row of events) {
    if (!row || !["first_run", "scan_finished"].includes(row.event)) continue;
    const { distinct_id: id, properties: props } = row;
    const at = Date.parse(row.timestamp);
    if (typeof id !== "string" || !id.trim() || !Number.isFinite(at) || at > end) continue;
    if (!histories.has(id)) histories.set(id, { first: Infinity, excluded: false, scans: [] });
    const history = histories.get(id);
    if (props?.ci !== false) history.excluded = true;
    else if (row.event === "first_run") history.first = Math.min(history.first, at);
    else history.scans.push({ at, outcome: props.outcome, cause: props.failure_cause });
  }

  const counts = {
    installs: 0, noScan: 0, firstCompleted: 0, completedWithinWeek: 0, otherFirstOutcome: 0,
    byFirstBlocker: Object.fromEntries(blockers.map(key => [key, { installs: 0, recoveredWithinWeek: 0 }])),
  };
  for (const { excluded, first, scans } of histories.values()) {
    // Every included install gets the same observation window, starting at first_run.
    const until = first + 7 * DAY;
    if (excluded || until > end || scans.some(scan => scan.at < first)) continue;
    counts.installs++;
    const attempts = scans.filter(scan => scan.at < until).sort((a, b) => a.at - b.at);
    const initial = attempts[0];
    if (!initial) { counts.noScan++; continue; }
    if (attempts.some(scan => scan.outcome === "completed")) counts.completedWithinWeek++;
    if (initial.outcome === "completed") counts.firstCompleted++;
    else if (blockers.includes(initial.cause)) {
      const group = counts.byFirstBlocker[initial.cause];
      group.installs++;
      if (attempts.some(scan => scan.at > initial.at && scan.outcome === "completed")) group.recoveredWithinWeek++;
    } else counts.otherFirstOutcome++;
  }
  return counts;
}

if (import.meta.main) {
  try {
    const counts = onboardingCohort(JSON.parse(readFileSync(0, "utf8")), process.argv[2]);
    console.log(JSON.stringify(counts, null, 2));
  } catch {
    console.error("Provide a JSON array of lifecycle events on stdin and an ISO cutoff argument.");
    process.exitCode = 1;
  }
}
