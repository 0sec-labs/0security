import test from "node:test";
import assert from "node:assert/strict";
import { onboardingCohort } from "./onboarding-cohort.mjs";

const event = (id, day, outcome, cause, ci = false) => ({
  distinct_id: id, event: outcome ? "scan_finished" : "first_run",
  timestamp: new Date(Date.UTC(2026, 0, day)).toISOString(),
  properties: { ci, outcome, failure_cause: cause },
});

test("counts one first blocker per mature non-CI install and later completion in the same week", () => {
  const data = [
    event("synthetic-a", 1), event("synthetic-a", 2, "not_configured", "no_model"),
    event("synthetic-a", 3, "not_configured", "provider_auth"), event("synthetic-a", 4, "completed"),
    event("b", 1), event("b", 2, "failed", "provider_invalid_request"), event("b", 8, "completed"),
    event("c", 1), event("c", 2, "completed"), event("c", 3, "failed", "no_model"),
    event("d", 1), event("d", 2, "not_configured", "provider_auth"), event("e", 1),
    event("ci", 1, undefined, undefined, true), event("ci", 2, "completed"),
    event("outside", 1, "completed"), event("recent", 9), event("prior", 2), event("prior", 1, "completed"),
  ];
  const counts = onboardingCohort(data.reverse(), "2026-01-10T00:00:00Z");
  assert.deepEqual(counts, {
    installs: 5, noScan: 1, firstCompleted: 1, completedWithinWeek: 2, otherFirstOutcome: 0,
    byFirstBlocker: {
      no_model: { installs: 1, recoveredWithinWeek: 1 },
      provider_auth: { installs: 1, recoveredWithinWeek: 0 },
      provider_invalid_request: { installs: 1, recoveredWithinWeek: 0 },
    },
  });
});
