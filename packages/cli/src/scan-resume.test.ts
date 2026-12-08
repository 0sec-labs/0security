import type { CoverageSummary } from "@0/engine/storage";
import { describe, expect, it } from "vitest";
import { leftText, resumeCommand, resumeHint, runBatchTally, shellQuote, UNREACHED_LISTED, unreachedLines, type UnreachedUnit } from "./scan-resume.js";

const tally = (total: number, reviewed: number, pending: number) => ({ total, reviewed, pending, skipped: 0 });
const summary = (over: Partial<CoverageSummary> = {}): CoverageSummary => ({ scanId: "scan-abc123", entryPoints: tally(57, 41, 16), otherGroups: tally(0, 0, 0), byKind: {}, notReached: { budget: 16 }, complete: false, ...over });
const stop = { budgetHit: false, budgetUsd: 5, timedOut: false, timeoutSeconds: 3600, failures: [] as string[] };

describe("shellQuote and resumeCommand", () => {
  it("leaves a plain path alone and quotes the rest", () => {
    expect(shellQuote("/home/me/app")).toBe("/home/me/app");
    expect(shellQuote("/home/me/my app")).toBe("'/home/me/my app'");
    expect(shellQuote("/tmp/it's")).toBe("'/tmp/it'\\''s'");
    expect(resumeCommand("/home/me/my app", "scan-1")).toBe("0security scan '/home/me/my app' --resume scan-1");
  });
});

describe("resumeHint", () => {
  it("is undefined for a complete review", () => expect(resumeHint("/a", summary({ complete: true }), stop)).toBeUndefined());

  it("says what stopped it, how much is left and the exact command, for a budget stop", () => {
    const hint = resumeHint("/code/app", summary(), { ...stop, budgetHit: true, budgetUsd: 0.1 })!;
    expect(hint.left).toBe("16 of 57 entry points not reached");
    expect(hint.stoppedBy).toBe("the $0.1 budget");
    expect(hint.command).toBe("0security scan /code/app --resume scan-abc123");
    expect(hint.text).toBe("Stopped because of the $0.1 budget; 16 of 57 entry points not reached.\nThe next command gets a budget of its own: --budget is per command, not for the whole scan, so the money left of this one is not carried over. Add --budget <usd> to set it.\nContinue with: 0security scan /code/app --resume scan-abc123  (reviews only the batches not yet reviewed; the ones already reviewed are not run or charged again; --budget is for that command alone)");
    expect(hint.status).toBe("budget_exhausted");
  });

  it("states the spend and never claims the budget was used when it was not", () => {
    const used = resumeHint("/a", summary(), { ...stop, budgetHit: true, budgetUsd: 3, spentUsd: 2.99, batches: { reviewed: 12, total: 22 } })!;
    expect(used.stoppedBy).toBe("the $3 budget ($2.99 spent; the $0.01 left is too little for another batch)");
    expect(used.text).toMatch(/^12 of 22 batches reviewed\. Stopped because of the \$3 budget/);
    const ceiling = resumeHint("/a", summary({ notReached: { "batch ceiling": 3 } }), { ...stop, budgetUsd: 3, spentUsd: 1.2, ceilingBatches: [4, 9], batchCeilingUsd: 1.5 })!;
    expect(ceiling.stoppedBy).toBe("batches 4, 9 reaching the per-batch ceiling of $1.5; the budget was not used up ($1.2 of $3 spent)");
    expect(ceiling.stoppedBy).not.toMatch(/the \$3 budget \(/);
    expect(ceiling.status).toBe("ceiling_stop");
    expect(ceiling.command).toBe("0security scan /a --resume scan-abc123 --batch-ceiling 3");
    expect(ceiling.text).toContain("--batch-ceiling <usd>");
  });

  it("names a budget or ceiling too small for a batch, with the numbers and both flags", () => {
    const hint = resumeHint("/a", summary({ notReached: { "budget too small for a batch": 16 } }), { ...stop, budgetUsd: 0.5, tooSmall: { batches: [1, 2], capUsd: 0.2, floorUsd: 0.4 } })!;
    expect(hint.stoppedBy).toBe("a budget too small for a batch: each batch may spend at most $0.2 (--budget $0.5) but needs at least $0.4; raise --budget or --batch-ceiling");
  });

  it("names the time limit", () => expect(resumeHint("/a", summary(), { ...stop, timedOut: true, timeoutSeconds: 600, timeoutExplicit: true })!.stoppedBy).toBe("the whole-scan time limit of 600s (--timeout), not the budget"));

  it("names a failed batch with its reason, and counts several", () => {
    expect(resumeHint("/a", summary(), { ...stop, failures: ["UND_ERR_SOCKET"] })!.stoppedBy).toBe("a failed batch: UND_ERR_SOCKET");
    expect(resumeHint("/a", summary(), { ...stop, failures: ["x", "x", "y"] })!.stoppedBy).toBe("3 failed batches: x");
  });

  it("falls back to the ledger's reasons when this run stopped for none", () => {
    expect(resumeHint("/a", summary({ notReached: { "thread failed": 2 } }), stop)!.stoppedBy).toBe("thread failed");
  });

  it("counts groups of other files when no entry point is left", () => {
    expect(leftText(summary({ entryPoints: tally(5, 5, 0), otherGroups: tally(3, 1, 2) }))).toBe("2 of 3 groups of other files not reached");
    expect(leftText(summary({ entryPoints: tally(1, 0, 1) }))).toBe("1 of 1 entry point not reached");
  });

  it("suggests switching models when units were refused by the model provider", () => {
    const hint = resumeHint("/code/app", summary({ notReached: { "refused by the model provider": 4 } }), stop)!;
    expect(hint.text).toContain("resume with --model <provider/model>, or add --fallback-model <model> (or --rerun-refused with ZERO_LLM_FALLBACK)");
  });
});

describe("resumeHint: one status, one reason", () => {
  it("blames the clock, not the per-batch ceiling or the budget, when time stopped a run that also had a ceiling hit (WebGoat resume run)", () => {
    const hint = resumeHint("/wg", summary(), { ...stop, budgetUsd: 3, spentUsd: 2.9849, timedOut: true, timeoutSeconds: 1800, timeoutExplicit: true, ceilingBatches: [18], batchCeilingUsd: 1, batches: { reviewed: 49, total: 58 } })!;
    expect(hint.status).toBe("timed_out");
    expect(hint.sentence).toBe("49 of 58 batches reviewed, 9 remaining. Stopped because of the whole-scan time limit of 1800s (--timeout), not the budget; 16 of 57 entry points not reached.");
    expect(hint.text).not.toMatch(/ceiling|not used up/);
    expect(hint.text).toContain("Add --timeout <seconds> to allow more time.");
  });

  it("labels run numbers as this run's next to the scan's own global numbers", () => {
    const hint = resumeHint("/wg", summary(), { ...stop, budgetHit: true, budgetUsd: 3, batches: { reviewed: 49, total: 58 }, run: { reviewed: 14, total: 23 } })!;
    expect(hint.sentence).toMatch(/^49 of 58 batches reviewed \(this run: 14 of 23\)\. Stopped/);
  });

  it("names a ceiling batch by the scan's own number, also in a resumed run", () => {
    const hint = resumeHint("/wg", summary(), { ...stop, budgetUsd: 3, ceilingBatches: [4], batchCeilingUsd: 1 })!;
    expect(hint.stoppedBy).toContain("batch 4 reaching the per-batch ceiling");
    expect(hint.stoppedBy).not.toContain("this run");
  });

  it("says what the scan has spent in all runs, and that --budget is for one command", () => {
    const hint = resumeHint("/wg", summary(), { ...stop, budgetHit: true, budgetUsd: 1, spentUsd: 1, scanSpentUsd: 2.3456 })!;
    expect(hint.text).toContain("--budget is per command, not for the whole scan");
    expect(hint.text).toContain("--budget is for that command alone, the scan has spent $2.3456 so far");
  });

  it("gives every status the same word in status and sentence", () => {
    const cases: Array<[string, Parameters<typeof resumeHint>[2]]> = [
      ["budget_exhausted", { ...stop, budgetHit: true }],
      ["ceiling_stop", { ...stop, ceilingBatches: [2], batchCeilingUsd: 1 }],
      ["timed_out", { ...stop, timedOut: true }],
      ["failed", { ...stop, failures: ["x"], failedAll: true }],
      ["partial", { ...stop, failures: ["x"] }],
      ["interrupted", { ...stop, interrupted: true, signal: "SIGINT" }],
    ];
    for (const [status, facts] of cases) {
      const hint = resumeHint("/a", summary(), facts)!;
      expect(hint.status).toBe(status);
      // Plain words: no status enum in the sentence a person reads (the status stays in the JSON field).
      expect(hint.sentence).toContain(status === "partial" ? `Stopped early, not everything was reached: ${hint.stoppedBy}` : `Stopped because of ${hint.stoppedBy}`);
      expect(hint.sentence).not.toMatch(/budget_exhausted|ceiling_stop|timed_out|\(partial\)|\(failed\)|\(interrupted\)/);
    }
  });

  it("is undefined when the review completed", () => expect(resumeHint("/a", summary({ complete: true }), stop)).toBeUndefined());
});

describe("a scan whose only gap is groups of other files", () => {
  // WebGoat: all 337 entry points reviewed, 4 groups of other files left in batch 44 (0-based 43) as "not opened".
  const webgoat = summary({ entryPoints: tally(337, 337, 0), otherGroups: tally(157, 153, 4), notReached: {} });
  const unreached: UnreachedUnit[] = [
    { kind: "other", path: "config/desktop", name: "2 files", files: ["config/desktop/start_webgoat.sh", "config/desktop/start_zap.sh"], batch: 44, reason: "not opened" },
    { kind: "other", path: "src/it/java/org/owasp/webgoat", name: "1 file", files: ["src/it/java/org/owasp/webgoat/ServerUrlConfig.java"], batch: 44, reason: "not opened" },
  ];

  it("blames the files the model did not open, not an earlier run that never happened, and names the units", () => {
    const hint = resumeHint("/code/webgoat", webgoat, { ...stop, batches: { reviewed: 60, total: 61 }, unreached })!;
    expect(hint.stoppedBy).toBe("files the model did not open");
    expect(hint.sentence).toBe("60 of 61 batches reviewed. Stopped early, not everything was reached: files the model did not open; 4 of 157 groups of other files not reached.");
    expect(hint.text).not.toMatch(/an earlier run|this run:/);
    expect(hint.text).toContain("All 337 entry points were reviewed; only groups of other files (code no entry-point pattern matched, such as tests and scripts) are left.\nNot reached:\n  config/desktop/start_webgoat.sh, config/desktop/start_zap.sh (other files, batch 44: not opened)\n  src/it/java/org/owasp/webgoat/ServerUrlConfig.java (other files, batch 44: not opened)\nContinue with: 0security scan /code/webgoat --resume scan-abc123");
    expect(hint.status).toBe("partial");
  });

  it("blames an earlier run only on a resume, when nothing recorded why", () => {
    expect(resumeHint("/a", webgoat, { ...stop })!.stoppedBy).toBe("units no batch reached");
    expect(resumeHint("/a", webgoat, { ...stop, resumed: true })!.stoppedBy).toBe("an earlier run");
  });

  it("names at most 10 units, entry points first, and points at --coverage for the rest", () => {
    const many: UnreachedUnit[] = [
      ...Array.from({ length: 11 }, (_, i): UnreachedUnit => ({ kind: "other", path: `lib/${i}`, files: [`lib/${i}/a.js`, `lib/${i}/b.js`, `lib/${i}/c.js`, `lib/${i}/d.js`], batch: 3 })),
      { kind: "http-route", path: "routes/r.js", startLine: 4, name: "GET /r", batch: 9, reason: "budget" },
    ];
    const lines = unreachedLines(many, summary({ entryPoints: tally(5, 4, 1), otherGroups: tally(11, 0, 11) }), "/my app");
    expect(lines[0]).toBe("Not reached:");
    expect(lines[1]).toBe("  routes/r.js:4 GET /r (http-route, batch 9: budget)");
    expect(lines[2]).toBe("  lib/0/a.js, lib/0/b.js, lib/0/c.js and 1 more file (other files, batch 3)");
    expect(lines).toHaveLength(1 + UNREACHED_LISTED + 1);
    expect(lines.at(-1)).toBe("  ... and 2 more; 0security scan '/my app' --coverage lists every unit");
  });
});

describe("runBatchTally", () => {
  it("counts a batch of this run reviewed only when none of its units is pending", () => {
    const units = [{ batch: 0, status: "reviewed" }, { batch: 1, status: "reviewed" }, { batch: 1, status: "pending" }, { batch: 2, status: "claimed" }, { batch: 3, status: "pending" }];
    expect(runBatchTally([{ index: 0 }, { index: 1 }, { index: 2 }], units)).toEqual({ reviewed: 1, total: 3 });
  });
});
