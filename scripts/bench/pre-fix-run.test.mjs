import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armArgs, budgetOf, parseArgs, runAll } from "./pre-fix-run.mjs";
import { appendLedger, ledgerTotal } from "./supervise.mjs";
import { ceiling, classOf, f2, median, minMax, scoreRun, summarizeArm } from "./pre-fix-score.mjs";

const key = { fixture: "fake", scope: "", items: [{ id: "F-1", path: "a.js", startLine: 1, endLine: 3, category: ["xss"] }, { id: "F-2", path: "b.js", startLine: 1, endLine: 3, category: "authz" }, { id: "F-3", path: "c.js", startLine: 1, endLine: 3, category: "command-injection" }], decoys: [], exclude: [] };

test("parseArgs: required model, arms, limits and defaults", () => {
  assert.throws(() => parseArgs(["--run"]), /--model is required/);
  assert.throws(() => parseArgs(["--model", "m"]), /--dry-run/);
  assert.throws(() => parseArgs(["--run", "--model", "m", "--arms", "B"]), /unknown arm/);
  assert.throws(() => parseArgs(["--run", "--model", "m", "--launch-stop", "70"]), /cannot be above/);
  const o = parseArgs(["--run", "--model", "m", "--out", "/tmp/x"]);
  assert.equal(o.cap, 60); assert.equal(o.launchStop, 54); assert.equal(o.stallMinutes, 15); assert.equal(o.ledger, "/tmp/x/ledger.txt");
});

test("budgetOf: one number or per app", () => {
  assert.equal(budgetOf("6", "x"), 6);
  assert.equal(budgetOf("open-webui=6,flowise=4.5", "flowise"), 4.5);
  assert.throws(() => budgetOf("open-webui=6", "flowise"), /no positive value/);
});

test("armArgs: every scan is scoped with --only-files; arm C has no model budget and uses the pre-pass tier", () => {
  const scoped = { ...key, scope: "/abs/scope.txt" };
  const o = { budget: 6, timeout: 100, model: "m", concurrency: 3 };
  const a = armArgs("A", "/f", "/f.json", o, scoped, "/t.yaml");
  assert.equal(a[a.indexOf("--only-files") + 1], "/abs/scope.txt");
  assert.ok(a.includes("--concurrency") && !a.includes("--tiers"));
  const c = armArgs("C", "/f", "/f.json", o, scoped, "/t.yaml");
  assert.equal(c[c.indexOf("--tiers") + 1], "/t.yaml");
  assert.equal(c[c.indexOf("--only-files") + 1], "/abs/scope.txt");
});

test("scoring: strict recall, precision, F2, medians, union, per class, ceiling", () => {
  assert.equal(median([3, 1, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); assert.deepEqual(minMax([2, 5, 1]), [1, 5]);
  assert.ok(Math.abs(f2(0.5, 1) - 5 * 0.5 / (4 * 0.5 + 1)) < 1e-9); assert.equal(f2(0, 0), 0);
  assert.equal(classOf(key.items[0]), "xss"); assert.equal(classOf(key.items[2]), "injection");
  const hit = (path, title, category) => ({ id: path, title, category, location: { path, startLine: 2 } });
  const s = scoreRun(key, [hit("a.js", "XSS via innerHTML", "xss"), hit("zzz.js", "Something else", "other")]);
  assert.equal(s.found, 1); assert.equal(s.findings, 2); assert.equal(s.recall, 1 / 3); assert.equal(s.precision, 0.5);
  const runs = [
    { valid: true, status: "ok", foundIds: ["F-1"], recall: 1 / 3, precision: 0.5, f2: 0.4, findings: 2, costUsd: 1, seconds: 60 },
    { valid: true, status: "ok", foundIds: ["F-1", "F-2"], recall: 2 / 3, precision: 0.5, f2: 0.6, findings: 4, costUsd: 3, seconds: 120 },
    { valid: false, status: "stalled", foundIds: [], recall: 0, precision: 0, f2: 0, findings: 0, costUsd: 2, seconds: 900 },
  ];
  const sum = summarizeArm(key, runs, ["a.js", "b.js"]);
  assert.equal(sum.validRuns, 2); assert.equal(sum.runs, 3);
  assert.equal(sum.recall.median, 0.5); assert.equal(sum.unionFound, 2); assert.equal(sum.costTotal, 6); assert.equal(sum.costPerFound, 2);
  assert.equal(sum.perClass.xss.unionRecall, 1); assert.equal(sum.perClass.injection.unionRecall, 0);
  assert.deepEqual(ceiling(key, ["a.js", "b.js"]), { anywhere: 2, primary: 2, items: 3, anywhereRate: 2 / 3, primaryRate: 2 / 3 });
});

// ---- the whole run loop against a fake scan CLI: no model, no network ---------------------------------------------------
function setup(behaviour) {
  const dir = mkdtempSync(join(tmpdir(), "0-prefix-test-"));
  const root = join(dir, "clones"); mkdirSync(join(root, "fake", "src"), { recursive: true });
  for (const f of ["a.js", "b.js", "c.js"]) writeFileSync(join(root, "fake", "src", f), "line1\nline2\nline3\n");
  writeFileSync(join(dir, "scope.txt"), "a.js\nb.js\nc.js\n");
  const cli = join(dir, "fake-cli.mjs");
  // The fake scan: --coverage prints its own spend; otherwise it prints progress and writes a report. Behaviour by marker file.
  writeFileSync(cli, `import {existsSync,writeFileSync,appendFileSync} from "node:fs";
const a=process.argv.slice(2); const val=(f)=>a[a.indexOf(f)+1];
const marker=${JSON.stringify(join(dir, "stalled-once"))};
if(a.includes("--coverage")){console.log(JSON.stringify({scan:{spentUsd:${behaviour.stallSpend ?? 0}}}));process.exit(0)}
appendFileSync(${JSON.stringify(join(dir, "args.log"))},JSON.stringify(a)+"\\n");
if(!a.includes("--only-files")){console.error("NOT SCOPED");process.exit(9)}
console.log("Source files: 3");
if(${JSON.stringify(behaviour.mode)}==="stall-first"&&!existsSync(marker)){writeFileSync(marker,"1");console.log("batch 1 of 3: reviewed");setInterval(()=>console.log("still working: 1 batch running, 1 of 3 reviewed in this run, 9 min elapsed"),100)}
else if(${JSON.stringify(behaviour.mode)}==="stall-always"){setInterval(()=>console.log("still working: 1 batch running, 0 of 3 reviewed in this run, 9 min elapsed"),100)}
else{console.log("batch 1 of 3: reviewed");writeFileSync(val("-o"),JSON.stringify({status:"ok",costUsd:${behaviour.cost ?? 1},findings:[{id:"f1",title:"XSS via innerHTML",category:"xss",severity:"high",location:{path:"a.js",startLine:2}}]}));}
`);
  const o = parseArgs(["--run", "--model", "fake", "--root", root, "--out", join(dir, "out"), "--cli", cli, "--arms", "A", "--repeat", "2", "--apps", "fake", "--budget", "5", "--cap", "10", "--launch-stop", "8", "--stall-minutes", "0.01", "--retries", "1", "--timeout", "60"]);
  const k = { ...key, scope: join(dir, "scope.txt") };
  return { dir, o, k };
}
const deps = (k) => ({ keys: [k], classify: (f) => ({ category: f.category }) });

test("run loop: records spend in the ledger, scoped scans, and stops at the cap", async () => {
  const { o, k } = setup({ mode: "ok", cost: 4 });
  const recs = await runAll(o, deps(k));
  assert.equal(recs.length, 2);
  assert.equal(recs[0].status, "ok"); assert.equal(recs[0].valid, true); assert.deepEqual(recs[0].foundIds, ["F-1"]);
  assert.equal(ledgerTotal(o.ledger), 8);
  // rep 2 was launched with ledger 4 + budget 5 <= 10, then the ledger is 8 = launch stop: nothing further may start
  const again = await runAll({ ...o, repeat: 1 }, deps(k));
  assert.equal(again[0].status, "skipped");
  assert.equal(ledgerTotal(o.ledger), 8);
  const saved = JSON.parse(readFileSync(join(o.out, "A-fake-1.json"), "utf8"));
  assert.equal(saved.status, "ok", "the skipped scan left rep 1's result file alone"); assert.deepEqual(saved.foundIds, ["F-1"]);
});

test("run loop: the ledger from an earlier harness run counts (restart safety)", async () => {
  const { o, k } = setup({ mode: "ok", cost: 1 });
  appendLedger(o.ledger, 6, "earlier run");
  // 6 spent, cap 10: only 4 USD are left, so a scan that needs its full 5 is not started (no underfunded scans)
  const recs = await runAll({ ...o, repeat: 1 }, deps(k));
  assert.equal(recs[0].status, "skipped");
  assert.match(recs[0].reason, /full \$5/);
  assert.equal(ledgerTotal(o.ledger), 6);
  assert.equal(existsSync(join(o.out, "A-fake-1.json")), false, "a scan that never started writes no result file");
  const ok = await runAll({ ...o, repeat: 1, cap: 12, launchStop: 11 }, deps(k));
  assert.equal(ok[0].status, "ok");
  assert.equal(ledgerTotal(o.ledger), 7);
  const launched = JSON.parse(readFileSync(join(o.out, "..", "args.log"), "utf8").trim().split("\n")[0]);
  assert.equal(launched[launched.indexOf("--budget") + 1], "5");
  appendLedger(o.ledger, 4, "more");
  const stopped = await runAll({ ...o, repeat: 1, cap: 12, launchStop: 11 }, deps(k));
  assert.equal(stopped[0].status, "skipped", "the ledger reached the launch stop");
});

test("run loop: a stalled scan is recorded as stalled with its spend, then retried once", async () => {
  const { o, k } = setup({ mode: "stall-first", cost: 1, stallSpend: 1.5 });
  const [rec] = await runAll({ ...o, repeat: 1 }, deps(k));
  assert.equal(rec.attempts.length, 2);
  assert.equal(rec.attempts[0].status, "stalled");
  assert.equal(rec.attempts[0].costUsd, 1.5);
  assert.equal(rec.attempts[0].costSource, "scan-ledger");
  assert.equal(rec.status, "ok");
  assert.equal(rec.costUsd, 2.5);
  assert.equal(ledgerTotal(o.ledger), 2.5);
});

test("run loop: a scan whose spend cannot be read is charged its whole budget, never zero", async () => {
  const { o, k } = setup({ mode: "stall-always" });
  // the fake --coverage prints no usable spend
  const noSpend = (await import("node:fs")).readFileSync(o.cli, "utf8").replace(/spentUsd:[^}]*\}/, "spentUsd:null}");
  writeFileSync(o.cli, noSpend);
  const [rec] = await runAll({ ...o, repeat: 1, retries: 0 }, deps(k));
  assert.equal(rec.attempts[0].costSource, "budget-upper-bound");
  assert.equal(ledgerTotal(o.ledger), 5);
});

test("run loop: a scan that stalls twice ends as stalled, is not valid, and its spend is still in the ledger", async () => {
  const { o, k } = setup({ mode: "stall-always", stallSpend: 0.75 });
  const [rec] = await runAll({ ...o, repeat: 1 }, deps(k));
  assert.equal(rec.status, "stalled"); assert.equal(rec.valid, false);
  assert.equal(ledgerTotal(o.ledger), 1.5);
});

test("run loop: the wall-clock limit stops the harness and kills the running scan", async () => {
  const { o, k } = setup({ mode: "stall-always" });
  const t0 = Date.now();
  const recs = await runAll({ ...o, repeat: 3, wallHours: 0.0004, stallMinutes: 30 }, deps(k));
  assert.ok(Date.now() - t0 < 15000);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].status, "wall-clock");
});
