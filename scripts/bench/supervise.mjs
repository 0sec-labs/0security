// Supervision for scored benchmark scans (issue #822): a stall watchdog, a spend ledger that survives restarts,
// a wall-clock limit, and cleanup so no scan process outlives the harness that started it. No model call lives here.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const GUARD = join(here, "guard-child.mjs");
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- ledger --------------------------------------------------------------------------------------------------------
// One line per spend: "<usd><TAB><label>". The first field is the amount, so a label can contain anything.
// A line that does not start with a number is an error, not a zero: a mis-parsed ledger must stop the run, not hide spend.

/** Parses ledger text into entries. Throws on a line whose first field is not a non-negative number. */
export function parseLedger(text) {
  return text.split("\n").filter((l) => l.trim()).map((line, i) => {
    const [amount, ...label] = line.split("\t");
    const usd = Number(amount);
    if (amount.trim() === "" || !Number.isFinite(usd) || usd < 0) throw new Error(`ledger line ${i + 1} does not start with a spend in USD: ${JSON.stringify(line.slice(0, 80))}`);
    return { usd, label: label.join("\t") };
  });
}

/** Total spend in a ledger file; 0 when the file does not exist yet. */
export function ledgerTotal(file) {
  return existsSync(file) ? parseLedger(readFileSync(file, "utf8")).reduce((a, e) => a + e.usd, 0) : 0;
}

/** Appends one spend. The label never holds a tab or a newline. */
export function appendLedger(file, usd, label) {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`refusing to write spend ${usd}`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${usd.toFixed(4)}\t${String(label).replace(/[\t\r\n]+/g, " ")}\n`);
}

/**
 * May a scan start? Never when the ledger already reached `launchStop`, and never when the ledger plus the scan's worst case
 * (its --budget) would pass `cap`. Returns { ok, reason }.
 */
export function mayStart({ total, worstCase, cap, launchStop }) {
  if (total >= launchStop) return { ok: false, reason: `ledger $${total.toFixed(2)} reached the launch stop $${launchStop}` };
  if (total + worstCase > cap) return { ok: false, reason: `ledger $${total.toFixed(2)} + worst case $${worstCase.toFixed(2)} would pass the cap $${cap}` };
  return { ok: true, reason: "" };
}

/** The largest --budget a scan may get: its own limit, or what is left under the cap. */
export const budgetFor = ({ total, cap, perScan }) => Math.max(0, Math.min(perScan, Number((cap - total).toFixed(4))));

// ---- progress ------------------------------------------------------------------------------------------------------
const HEARTBEAT = /^\s*still working:/;
const REVIEWED = /(\d+) of (\d+) reviewed/;

/**
 * Is this output line progress? A heartbeat ("still working: ...") is printed even by a hung batch, so it is progress only
 * when its reviewed count moved. Every other line (a batch finished, a spend line, a retry) is progress.
 */
export function makeProgressJudge() {
  let reviewed = -1;
  return (line) => {
    if (!line.trim()) return false;
    if (!HEARTBEAT.test(line)) return true;
    const m = REVIEWED.exec(line);
    if (!m) return false;
    const n = Number(m[1]);
    const moved = n !== reviewed;
    reviewed = n;
    return moved && n > 0;
  };
}

// ---- process trees -------------------------------------------------------------------------------------------------

/** Descendants of `pid` from the text of `ps -A -o pid=,ppid=`, deepest first. */
export function descendantsFrom(psText, pid) {
  const kids = new Map();
  for (const line of psText.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) kids.set(Number(m[2]), [...(kids.get(Number(m[2])) ?? []), Number(m[1])]);
  }
  const order = [];
  const walk = (p) => { for (const k of kids.get(p) ?? []) { walk(k); order.push(k); } };
  walk(Number(pid));
  return order;
}

const listProcesses = () => spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "";
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const signal = (pid, sig) => { try { process.kill(pid, sig); } catch { /* already gone */ } };

/**
 * Kills a process, everything below it and its process group: SIGTERM first, SIGKILL after `graceMs` for what is still alive.
 * Returns the pids it signalled. Never throws.
 */
export async function killTree(pid, { graceMs = 3000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return [];
  const pids = [...descendantsFrom(listProcesses(), pid), pid];
  signal(-pid, "SIGTERM");
  for (const p of pids) signal(p, "SIGTERM");
  const end = Date.now() + graceMs;
  while (Date.now() < end && pids.some(alive)) await sleep(Math.min(50, graceMs));
  signal(-pid, "SIGKILL");
  for (const p of pids) if (alive(p)) signal(p, "SIGKILL");
  return pids;
}

/** Synchronous last resort for an `exit` handler: SIGKILL the group and the tree of each pid. */
export function killTreeSync(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  for (const p of descendantsFrom(listProcesses(), pid)) signal(p, "SIGKILL");
  signal(-pid, "SIGKILL");
  signal(pid, "SIGKILL");
}

// ---- registry: everything the harness started, killed when the harness goes ------------------------------------------
const started = new Set();
let hooked = false;

/** Kills every guard the harness still has running. */
export async function killAll(opts) { await Promise.all([...started].map((pid) => killTree(pid, opts))); started.clear(); }
export const runningPids = () => [...started];

/** Makes SIGINT, SIGTERM, SIGHUP, an uncaught error and a normal exit take every started scan down. Call once. */
export function installCleanup(onStop = () => {}) {
  if (hooked) return;
  hooked = true;
  process.on("exit", () => { for (const pid of started) killTreeSync(pid); });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => { onStop(sig); killAll({ graceMs: 2000 }).finally(() => process.exit(sig === "SIGINT" ? 130 : 143)); });
  }
  process.on("uncaughtException", (e) => { console.error(e?.stack ?? e); for (const pid of started) killTreeSync(pid); process.exit(1); });
}

/** Keeps a Mac awake while this process lives (caffeinate -i -w <pid>). Quietly does nothing elsewhere. */
export function keepAwake() {
  if (process.platform !== "darwin") return false;
  try { spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", detached: false }).on("error", () => {}).unref(); return true; } catch { return false; }
}

// ---- one supervised scan -------------------------------------------------------------------------------------------

/**
 * Runs a command (through the guard, which kills the command when this process dies) and watches it.
 *   stallMs      no progress line for this long: kill the tree, status "stalled"
 *   hardMs       the command may not run longer than this: status "timeout"
 *   deadlineAt   epoch ms of the harness's wall-clock limit: status "wall-clock"
 * Resolves { status, code, signal, seconds, lines } where status is "exited", "stalled", "timeout" or "wall-clock".
 * `onLine(line, stream)` sees every output line. Never rejects for a failing command.
 */
export function superviseScan({ command, args, env, cwd, stallMs, hardMs, deadlineAt, onLine = () => {}, pollMs = 250, graceMs = 3000, guard = GUARD }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const judge = makeProgressJudge();
    let lastProgress = t0;
    let lines = 0;
    let killedFor;
    const child = spawn(process.execPath, [guard, String(process.pid), command, ...args], { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    started.add(child.pid);
    const feed = (stream) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          lines++;
          if (judge(line)) lastProgress = Date.now();
          onLine(line, stream === child.stdout ? "stdout" : "stderr");
        }
      });
    };
    feed(child.stdout); feed(child.stderr);
    let stopping = false;
    const stop = async (why) => { if (stopping) return; stopping = true; killedFor = why; await killTree(child.pid, { graceMs }); };
    const timer = setInterval(() => {
      const now = Date.now();
      if (deadlineAt !== undefined && now >= deadlineAt) void stop("wall-clock");
      else if (now - t0 >= hardMs) void stop("timeout");
      else if (now - lastProgress >= stallMs) void stop("stalled");
    }, pollMs);
    child.on("error", () => {});
    child.on("close", (code, sig) => {
      clearInterval(timer);
      started.delete(child.pid);
      // The guard is gone; sweep anything it left (a console server the scan started) with the group signal.
      signal(-child.pid, "SIGKILL");
      resolve({ status: killedFor ?? "exited", code, signal: sig, seconds: (Date.now() - t0) / 1000, lines });
    });
  });
}
