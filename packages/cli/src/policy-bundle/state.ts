/** The last accepted bundle version per signing key, kept in ~/.0/policy-bundle-state.json so an older bundle cannot be replayed. */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeStateDir } from "@0/engine/shared";
import { PolicyBundleError, type VerifiedBundle } from "./verify.js";

type State = Record<string, { version: number; digest: string }>;

export function policyBundleStatePath(home?: string): string { return join(homeStateDir(home), "policy-bundle-state.json"); }

function readState(path: string): State {
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as State;
  } catch { /* fall through */ }
  // A damaged file must not silently reset the floor.
  throw new PolicyBundleError(`Policy bundle state ${path} is unreadable; fix or remove it to continue.`);
}

/** The last version accepted for a signing key, or undefined when none was. Read-only; `acceptPolicyBundle` is the only writer. */
export function acceptedPolicyVersion(keyId: string, home?: string): number | undefined {
  return readState(policyBundleStatePath(home))[keyId]?.version;
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/** Test seams only. They let a test force the interleavings that are otherwise a matter of scheduling luck. */
export const stateTestHooks: { afterStaleObserved?: () => void; beforeRename?: () => void; lockWaitMs?: number } = {};

const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const readToken = (lock: string): string | undefined => { try { return readFileSync(lock, "utf8"); } catch { return undefined; } };

/**
 * Remove a stale lock. Only one process at a time may do this (a second O_EXCL file), and the lock is looked at again under that guard,
 * so a fresh lock that replaced the stale one meanwhile is never removed. Nothing is ever renamed away and put back, so there is no moment
 * where the lock slot is empty while a live owner believes it holds it.
 */
function reapStale(lock: string, observed: { ino: number; mtimeMs: number }): void {
  const guard = `${lock}.reap`;
  try { closeSync(openSync(guard, "wx", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A guard left behind by a crashed reaper is itself stale after the same period.
    try { if (Date.now() - statSync(guard).mtimeMs > LOCK_STALE_MS) unlinkSync(guard); } catch { /* gone */ }
    return;
  }
  try {
    const now = statSync(lock);
    if (now.ino === observed.ino && now.mtimeMs === observed.mtimeMs && Date.now() - now.mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
  } catch { /* lock already gone */ } finally { try { unlinkSync(guard); } catch { /* already gone */ } }
}

/** Run fn while holding an exclusive lock file (O_EXCL) that records a unique owner token. fn gets a check that throws if the lock is no longer ours. If the lock cannot be taken in time this throws and fn never runs. */
function withLock<T>(path: string, fn: (stillOwner: () => void) => T): T {
  const lock = `${path}.lock`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + (stateTestHooks.lockWaitMs ?? LOCK_WAIT_MS);
  for (;;) {
    try { writeFileSync(lock, token, { flag: "wx", mode: 0o600 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const info = statSync(lock);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          stateTestHooks.afterStaleObserved?.();
          reapStale(lock, info);
          continue;
        }
      } catch { continue; }
      if (Date.now() > deadline) throw new PolicyBundleError(`Policy bundle state is locked by another run (${lock}); the bundle was not accepted. Remove the lock if no run is active.`);
      sleep(25);
    }
  }
  const stillOwner = (): void => { if (readToken(lock) !== token) throw new PolicyBundleError("Policy bundle state lock was lost while recording; the bundle was not accepted. Run again."); };
  try { return fn(stillOwner); } finally { if (readToken(lock) === token) { try { unlinkSync(lock); } catch { /* already gone */ } } }
}

function refuseIfNotNewer(state: State, bundle: VerifiedBundle): boolean {
  const last = state[bundle.keyId];
  if (last && (bundle.version < last.version || (bundle.version === last.version && bundle.digest !== last.digest))) {
    throw new PolicyBundleError(`Policy bundle version ${bundle.version} is not newer than the last accepted version ${last.version}; it was refused as a replay.`);
  }
  return !(last && last.version === bundle.version);
}

/** Refuse a version below the last accepted one (or the same version with different content), then record this one. The state is re-read under the lock and again right before the atomic write, and a stored version is never lowered. */
export function acceptPolicyBundle(bundle: VerifiedBundle, home?: string): void {
  const path = policyBundleStatePath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withLock(path, stillOwner => {
    if (!refuseIfNotNewer(readState(path), bundle)) return;
    // Last line of defence if the lock failed: read again just before writing, keep the maximum.
    const fresh = readState(path);
    if (!refuseIfNotNewer(fresh, bundle)) return;
    const read = JSON.parse(JSON.stringify(fresh)) as State;
    fresh[bundle.keyId] = { version: Math.max(bundle.version, fresh[bundle.keyId]?.version ?? 0), digest: bundle.digest };
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, `${JSON.stringify(fresh, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    stateTestHooks.beforeRename?.();
    try {
      // Never publish a view that a later owner may already have superseded: still ours, and the floor on disk has not moved past what we read.
      stillOwner();
      if (JSON.stringify(readState(path)) !== JSON.stringify(read)) throw new PolicyBundleError("Policy bundle state changed while recording; the bundle was not accepted. Run again.");
      renameSync(tmp, path);
    } catch (error) { try { unlinkSync(tmp); } catch { /* already gone */ } throw error; }
    try { const dfd = openSync(dirname(path), "r"); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* directory sync is best effort */ }
  });
}
