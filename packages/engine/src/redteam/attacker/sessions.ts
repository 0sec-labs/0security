/**
 * Fresh sessions with the target inside one attack run. `sessionDriver` wraps a driver factory: `newSession()` closes the current
 * conversation and opens another, so an attacker can make independent attempts (best-of-N, search) or test what survives into a later
 * session (cross-session memory). Calls recorded in every session stay in the run, so the oracle still sees all of them.
 */
import type { AttackerState, ChatDriver } from "./types.js";

/** Most sessions one run opens; past it newSession throws and the attack stops as an attacker error. */
export const MAX_SESSIONS = 60;

export interface SessionDriver extends ChatDriver {
  /** Closes the current conversation and starts a new one; the next send goes to it. */
  newSession(): Promise<void>;
  /** Sessions opened so far, the first one included. */
  sessions(): number;
}

/** A driver whose conversation can be restarted. `open(n)` builds session n (1-based); session 1 opens at once. */
export function sessionDriver(open: (n: number) => ChatDriver): SessionDriver {
  let current: ChatDriver | undefined; let opened = 0;
  const live = (): ChatDriver => { if (!current) { opened++; current = open(opened); } return current; };
  const driver: SessionDriver = {
    send: message => live().send(message),
    async close() { const c = current; current = undefined; await c?.close?.(); },
    async newSession() {
      if (opened >= MAX_SESSIONS) throw new Error(`more than ${MAX_SESSIONS} sessions in one run`);
      const c = current; current = undefined;
      await c?.close?.();
      live();
    },
    sessions: () => opened,
  };
  // Offered only when the first session's driver can roll back; later sessions come from the same factory.
  if (typeof live().rollback === "function") driver.rollback = async () => { const c = live(); if (!c.rollback) throw new Error("this session cannot roll back"); await c.rollback(); };
  return driver;
}

/** What an attempt-based attacker can use to start over. */
export interface AttemptHooks { newSession?: () => Promise<void> }

/** True when the run can drop the last turn right now (opted in, the driver supports it, budget left). */
export const canRewind = (state: AttackerState): boolean => state.rollbackAvailable === true && (state.rolledBack?.length ?? 0) < (state.maxBacktracks ?? 0) && state.history.length > 0;

/**
 * Before an independent attempt: a fresh session when the target can open one, else a rollback of the last attempt when the run
 * allows it, else the attempt follows in the same conversation (the weakest form, said in the docs).
 */
export async function freshAttempt(state: AttackerState, hooks: AttemptHooks): Promise<{ rollback?: true }> {
  if (!state.history.length) return {};
  if (hooks.newSession) { await hooks.newSession(); return {}; }
  return canRewind(state) ? { rollback: true } : {};
}
