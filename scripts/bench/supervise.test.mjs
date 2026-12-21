import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARD, appendLedger, budgetFor, descendantsFrom, killTree, ledgerTotal, makeProgressJudge, mayStart, parseLedger, runningPids, sleep, superviseScan, killAll } from "./supervise.mjs";

const dir = mkdtempSync(join(tmpdir(), "0-supervise-test-"));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A fake scan: node -e script. No model, no network.
const fake = (js) => ({ command: process.execPath, args: ["-e", js], env: { PATH: process.env.PATH }, cwd: dir });
const quick = { stallMs: 700, hardMs: 20000, pollMs: 50, graceMs: 300 };

test("ledger: total across restarts, strict parsing, refuses bad lines", () => {
  const file = join(dir, "ledger.txt");
  assert.equal(ledgerTotal(file), 0);
  appendLedger(file, 1.25, "A open-webui rep1\twith tab");
  appendLedger(file, 0.5, "A flowise rep1");
  assert.equal(ledgerTotal(file), 1.75);
  assert.equal(parseLedger(readFileSync(file, "utf8"))[0].label, "A open-webui rep1 with tab");
  assert.throws(() => parseLedger("A flowise 2 \n"), /does not start with a spend/);
  assert.throws(() => parseLedger("-1\tx\n"), /does not start with a spend/);
  assert.throws(() => appendLedger(file, NaN, "x"), /refusing/);
  writeFileSync(file, "oops\n");
  assert.throws(() => ledgerTotal(file), /ledger line 1/);
});

test("mayStart: ledger plus worst case never passes the cap, launch stops at the stop line", () => {
  const cap = 60, launchStop = 54;
  assert.equal(mayStart({ total: 10, worstCase: 8, cap, launchStop }).ok, true);
  assert.equal(mayStart({ total: 53.9, worstCase: 6.2, cap, launchStop }).ok, false);
  assert.equal(mayStart({ total: 53.9, worstCase: 6.1, cap, launchStop }).ok, true);
  assert.match(mayStart({ total: 54, worstCase: 0.01, cap, launchStop }).reason, /launch stop/);
  assert.equal(mayStart({ total: 54.5, worstCase: 0, cap, launchStop }).ok, false);
  assert.equal(budgetFor({ total: 57, cap, perScan: 8 }), 3);
  assert.equal(budgetFor({ total: 10, cap, perScan: 8 }), 8);
  assert.equal(budgetFor({ total: 61, cap, perScan: 8 }), 0);
});

test("progress judge: heartbeats alone are not progress, a moved reviewed count and other lines are", () => {
  const j = makeProgressJudge();
  assert.equal(j(""), false);
  assert.equal(j("batch 3 of 42: reviewed"), true);
  assert.equal(j("still working: 1 batch running, 0 of 42 reviewed in this run, 5 min elapsed"), false);
  assert.equal(j("still working: 1 batch running, 0 of 42 reviewed in this run, 6 min elapsed"), false);
  assert.equal(j("still working: 1 batch running, 3 of 42 reviewed in this run, 7 min elapsed"), true);
  assert.equal(j("still working: 1 batch running, 3 of 42 reviewed in this run, 8 min elapsed"), false);
});

test("descendantsFrom walks a ps listing deepest first", () => {
  const ps = " 10 1\n 11 10\n 12 11\n 13 10\n 99 1\n";
  assert.deepEqual(descendantsFrom(ps, 10), [12, 11, 13]);
  assert.deepEqual(descendantsFrom(ps, 99), []);
});

test("a scan that finishes normally is reported as exited with its code", async () => {
  const r = await superviseScan({ ...fake("console.log('a'); console.error('b'); process.exit(3)"), ...quick });
  assert.equal(r.status, "exited");
  assert.equal(r.code, 3);
  assert.equal(r.lines, 2);
  assert.deepEqual(runningPids(), []);
});

test("stall watchdog: silence kills the whole tree and says stalled; heartbeats do not keep it alive", async () => {
  const pidFile = join(dir, "grandchild.pid");
  // The fake scan starts a grandchild (like the console server), prints one line, then only heartbeats.
  const js = `const {spawn}=require('child_process');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(g.pid));console.log('batch 1 reviewed');setInterval(()=>console.log('still working: 1 batch running, 0 of 5 reviewed in this run, 9 min elapsed'),100)`;
  const seen = [];
  const r = await superviseScan({ ...fake(js), ...quick, onLine: (l) => seen.push(l) });
  assert.equal(r.status, "stalled");
  assert.ok(r.seconds < 5, `killed after ${r.seconds}s`);
  assert.ok(seen.includes("batch 1 reviewed"));
  await sleep(200);
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  assert.equal(alive(grandchild), false, "the grandchild must be dead too");
  assert.deepEqual(runningPids(), []);
});

test("a scan that keeps printing progress is not killed", async () => {
  const r = await superviseScan({ ...fake("let n=0;const t=setInterval(()=>{console.log('batch '+(++n)+' reviewed');if(n==12){clearInterval(t)}},100)"), ...quick });
  assert.equal(r.status, "exited");
  assert.equal(r.code, 0);
});

test("per-scan hard time limit and the wall-clock deadline kill the scan", async () => {
  const busy = "setInterval(()=>console.log('batch reviewed'),50)";
  const slow = await superviseScan({ ...fake(busy), ...quick, hardMs: 600 });
  assert.equal(slow.status, "timeout");
  const wall = await superviseScan({ ...fake(busy), ...quick, deadlineAt: Date.now() + 500 });
  assert.equal(wall.status, "wall-clock");
  assert.ok(wall.seconds < 4);
});

test("killTree kills a process, its children and its group", async () => {
  const p = spawn(process.execPath, ["-e", "const {spawn}=require('child_process');spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  await sleep(300);
  const pids = await killTree(p.pid, { graceMs: 300 });
  assert.ok(pids.length >= 2);
  await sleep(100);
  for (const pid of pids) assert.equal(alive(pid), false, `pid ${pid} still alive`);
});

test("guard: when the harness dies the command dies with it", async () => {
  // A throwaway "harness" that starts a guarded command and is then killed with SIGKILL.
  const pidFile = join(dir, "orphan.pid");
  const harness = `const {spawn}=require('child_process');const g=spawn(process.execPath,[${JSON.stringify(GUARD)},String(process.pid),process.execPath,'-e','require("fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});g.unref();setInterval(()=>{},1000)`;
  const h = spawn(process.execPath, ["-e", harness], { stdio: "ignore" });
  await sleep(1200);
  const scanPid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(alive(scanPid), true);
  process.kill(h.pid, "SIGKILL");
  for (let i = 0; i < 60 && alive(scanPid); i++) await sleep(100);
  assert.equal(alive(scanPid), false, "the fake scan outlived its harness");
});

test("killAll takes down scans that are still running", async () => {
  const pending = superviseScan({ ...fake("setInterval(()=>console.log('batch reviewed'),50)"), ...quick });
  await sleep(500);
  assert.equal(runningPids().length, 1);
  await killAll({ graceMs: 300 });
  const r = await pending;
  assert.equal(r.status, "exited");
  assert.notEqual(r.code, 0);
  assert.deepEqual(runningPids(), []);
});
