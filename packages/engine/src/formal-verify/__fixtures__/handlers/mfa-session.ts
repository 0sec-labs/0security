/**
 * Case 6 — Stateful auth / MFA / invite-revoke / session flow.
 */
export type AuthPhase = "anon" | "password_ok" | "mfa_ok" | "session";

export interface AuthState {
  phase: AuthPhase;
  inviteValid: boolean;
  mfaPassed: boolean;
  sessionOpen: boolean;
}

export function createAuth(inviteValid = true): AuthState {
  return { phase: "anon", inviteValid, mfaPassed: false, sessionOpen: false };
}

export type AuthAction =
  | { type: "accept_invite" }
  | { type: "revoke_invite" }
  | { type: "password" }
  | { type: "mfa" }
  | { type: "open_session" };

/** Vulnerable: open_session allowed after password alone; revoked invite still usable. */
export function applyVulnerable(state: AuthState, action: AuthAction): AuthState {
  const next = { ...state };
  if (action.type === "revoke_invite") {
    next.inviteValid = false;
    return next;
  }
  if (action.type === "accept_invite") {
    // BUG: ignores inviteValid
    next.phase = "anon";
    return next;
  }
  if (action.type === "password") {
    next.phase = "password_ok";
    return next;
  }
  if (action.type === "mfa") {
    next.mfaPassed = true;
    next.phase = "mfa_ok";
    return next;
  }
  if (action.type === "open_session") {
    // BUG: MFA not required
    if (next.phase === "password_ok" || next.phase === "mfa_ok") {
      next.sessionOpen = true;
      next.phase = "session";
    }
    return next;
  }
  return next;
}

/** Patched: invite must be valid; MFA required before session. */
export function applyPatched(state: AuthState, action: AuthAction): AuthState {
  const next = { ...state };
  if (action.type === "revoke_invite") {
    next.inviteValid = false;
    if (!next.sessionOpen) next.phase = "anon";
    return next;
  }
  if (action.type === "accept_invite") {
    if (!next.inviteValid) return next;
    return next;
  }
  if (action.type === "password") {
    if (!next.inviteValid) return next;
    next.phase = "password_ok";
    return next;
  }
  if (action.type === "mfa") {
    if (next.phase !== "password_ok") return next;
    next.mfaPassed = true;
    next.phase = "mfa_ok";
    return next;
  }
  if (action.type === "open_session") {
    if (next.phase === "mfa_ok" && next.mfaPassed && next.inviteValid) {
      next.sessionOpen = true;
      next.phase = "session";
    }
    return next;
  }
  return next;
}

export function replayAuth(
  apply: (s: AuthState, a: AuthAction) => AuthState,
  actions: AuthAction[],
  initial = createAuth(true),
): AuthState {
  return actions.reduce((s, a) => apply(s, a), initial);
}
