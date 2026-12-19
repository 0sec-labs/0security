// Pure pieces of the cost-per-scan hill-climb loop (scripts/bench/cost-hillclimb.mjs): run classification, statistics,
// the interleaved schedule, the spend cap, the keep/revert gate and the stop rule. No I/O here, so the tests can drive them.

/** Outcomes that are never scored for quality or cost. A timeout or partial run is a reliability fact, not a recall of 0. */
export const INCOMPLETE_OUTCOMES = ["partial", "timeout", "failed"];

/**
 * One outcome per run: "complete", "partial", "timeout" or "failed".
 * A run is complete only when it wrote a report whose status is "complete" (or that has no status and no partial marker).
 */
export function classifyRun(run) {
  if (!run || run.hasReport === false || run.status === "no report") {
    const text = [run?.status, run?.reason, run?.exitReason].map(v => v ?? "").join(" ").toLowerCase();
    return run?.timedOut || run?.killedByHarness || /time.?out|time.?limit|timed_out|time_cap/.test(text) ? "timeout" : "failed";
  }
  const status = String(run.status ?? "").toLowerCase();
  if (run.timedOut || run.killedByHarness || /time.?out|timed_out|time_cap/.test(status)) return "timeout";
  if (status === "failed" || status === "cancelled" || status === "interrupted") return "failed";
  if (run.partial === true || run.coverageComplete === false) return "partial";
  if (["partial", "budget_exhausted", "ceiling_stop", "budget"].includes(status)) return "partial";
  if (status === "" || status === "complete" || status === "completed" || status === "ok") return "complete";
  return "partial";
}

export const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
/** Sample standard deviation (n - 1). Fewer than 2 values: 0. */
export function sd(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
/** Median absolute deviation, scaled to be comparable with a standard deviation for normal data. */
export function mad(xs) {
  if (!xs.length) return 0;
  const m = median(xs);
  return 1.4826 * median(xs.map(x => Math.abs(x - m)));
}

const nums = (runs, key) => runs.map(r => r[key]).filter(v => typeof v === "number" && Number.isFinite(v));

/**
 * Summarize the runs of one config. Quality and cost use complete runs only; timeouts, partial runs and failures are
 * counted separately and only feed the complete-run rate.
 */
export function summarizeRuns(runs, { spread = "sd" } = {}) {
  const tagged = runs.map(run => ({ ...run, outcome: classifyRun(run) }));
  const complete = tagged.filter(r => r.outcome === "complete");
  const counts = { complete: 0, partial: 0, timeout: 0, failed: 0 };
  for (const r of tagged) counts[r.outcome]++;
  const spreadOf = spread === "mad" ? mad : sd;
  const stat = xs => ({ n: xs.length, median: median(xs), mean: mean(xs), sd: sd(xs), spread: spreadOf(xs) });
  return {
    runs: tagged.length,
    counts,
    completeRuns: complete.length,
    completeRate: tagged.length ? complete.length / tagged.length : null,
    tokens: stat(nums(complete, "tokens")),
    costUsd: stat(nums(complete, "costUsd")),
    recall: stat(nums(complete, "recall")),
    strictPrecision: stat(nums(complete, "strictPrecision")),
    loadavgMax: tagged.length ? Math.max(...tagged.map(r => r.loadavg?.[0] ?? 0)) : null,
    outcomes: tagged.map(r => ({ config: r.config, fixture: r.fixture ?? null, rep: r.rep, outcome: r.outcome, status: r.status ?? null, loadavg: r.loadavg ?? null })),
  };
}

/**
 * Interleaved, rotated schedule: every repeat runs every config once, and the order rotates by one each repeat, so drift
 * in host load or provider latency favours no config. With fixtures, each (repeat, fixture) block rotates on its own.
 */
export function interleavedSchedule(configs, repeats, fixtures = [null]) {
  const schedule = [];
  let block = 0;
  for (let rep = 1; rep <= repeats; rep++) {
    for (const fixture of fixtures) {
      const order = configs.map((_, i) => configs[(i + block) % configs.length]);
      for (const config of order) schedule.push({ rep, fixture, config });
      block++;
    }
  }
  return schedule;
}

/**
 * Spend cap. A run may start only while the spend so far is below the cap and, once a run cost has been seen (or an
 * estimate is given), while spend + the largest run cost seen so far stays within the cap. The first run has no estimate,
 * so it can overshoot by at most one run.
 */
export function createSpendCap(capUsd, estimateUsd = null) {
  let spent = 0;
  let maxRun = estimateUsd;
  return {
    get spent() { return spent; },
    get cap() { return capUsd; },
    canStart() {
      if (!(capUsd >= 0) || !Number.isFinite(capUsd)) return true;
      if (spent >= capUsd) return false;
      if (maxRun !== null && spent + maxRun > capUsd) return false;
      return true;
    },
    record(costUsd) {
      const c = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
      spent += c;
      if (c > 0) maxRun = maxRun === null ? c : Math.max(maxRun, c);
    },
  };
}

const EPS = 1e-12;
const fmt = (v, d = 3) => (v === null || v === undefined || Number.isNaN(v) ? "n/a" : Number(v).toFixed(d));

/**
 * Keep/revert gate for one candidate against the current baseline. All four conditions must hold:
 *  1. median tokens (or cost, "metric") drops by more than the baseline spread (sd, or MAD with spread "mad")
 *  2. recall >= baseline recall - 1 baseline sd
 *  3. strict precision not worse than baseline (skipped, and said so, when neither side measured it)
 *  4. complete-run rate not worse than baseline
 * Fewer than minComplete complete runs on either side is "inconclusive", never a keep.
 */
export function decideKeep(baseline, candidate, { metric = "tokens", minComplete = 2 } = {}) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  if (baseline.completeRuns < minComplete || candidate.completeRuns < minComplete) {
    return { decision: "inconclusive", keep: false, checks, reasons: ["fewer than " + minComplete + " complete runs (baseline " + baseline.completeRuns + ", candidate " + candidate.completeRuns + ")"] };
  }
  const b = baseline[metric], c = candidate[metric];
  if (b.median === null || c.median === null) {
    return { decision: "inconclusive", keep: false, checks, reasons: ["no " + metric + " measured on complete runs"] };
  }
  const drop = b.median - c.median;
  add("cost", drop > b.spread + EPS, "median " + metric + " " + fmt(b.median) + " -> " + fmt(c.median) + " (drop " + fmt(drop) + ", baseline spread " + fmt(b.spread) + ")");

  if (baseline.recall.n && candidate.recall.n) {
    const floor = baseline.recall.mean - baseline.recall.sd;
    add("recall", candidate.recall.mean >= floor - EPS, "recall mean " + fmt(baseline.recall.mean) + " -> " + fmt(candidate.recall.mean) + " (floor " + fmt(floor) + " = baseline - 1 sd)");
  } else {
    add("recall", false, "recall not measured on complete runs");
  }

  if (baseline.strictPrecision.n && candidate.strictPrecision.n) {
    add("precision", candidate.strictPrecision.mean >= baseline.strictPrecision.mean - EPS, "strict precision mean " + fmt(baseline.strictPrecision.mean) + " -> " + fmt(candidate.strictPrecision.mean));
  } else if (!baseline.strictPrecision.n && !candidate.strictPrecision.n) {
    checks.push({ name: "precision", pass: true, skipped: true, detail: "strict precision not measured by this adapter" });
  } else {
    add("precision", false, "strict precision measured on only one side");
  }

  add("completeRate", candidate.completeRate >= baseline.completeRate - EPS, "complete-run rate " + fmt(baseline.completeRate, 2) + " -> " + fmt(candidate.completeRate, 2));

  const keep = checks.every(ch => ch.pass);
  return { decision: keep ? "keep" : "revert", keep, checks, reasons: checks.filter(ch => !ch.pass).map(ch => ch.name + ": " + ch.detail) };
}

/** Tracks the stop rule: stop after 'limit' consecutive iterations in which no candidate was kept. */
export function createStopRule(limit = 2) {
  let streak = 0;
  return {
    get streak() { return streak; },
    /** Returns true when the loop should stop. */
    record(improved) {
      streak = improved ? 0 : streak + 1;
      return streak >= limit;
    },
  };
}

/** The candidate to keep among those that passed: the largest median drop on the metric. Ties keep the earlier one. */
export function pickBest(decisions, metric = "tokens") {
  let best = null;
  for (const d of decisions) {
    if (!d.gate.keep) continue;
    const drop = d.baselineSummary[metric].median - d.candidateSummary[metric].median;
    if (!best || drop > best.drop + EPS) best = { ...d, drop };
  }
  return best;
}
