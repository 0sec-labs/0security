/**
 * Case 5 — Multi-step double-spend / coupon reuse.
 * Stateful service with intentional race-friendly coupon reuse when vulnerable.
 */
export interface WalletState {
  balance: number;
  coupons: Set<string>;
  usedCoupons: Set<string>;
}

export function createWallet(balance: number, coupons: string[] = ["SAVE10"]): WalletState {
  return { balance, coupons: new Set(coupons), usedCoupons: new Set() };
}

export type WalletAction =
  | { type: "redeem"; coupon: string; amount: number }
  | { type: "spend"; amount: number }
  | { type: "credit"; amount: number };

/** Vulnerable: does not mark coupon used until after credit — allows double redeem. */
export function applyVulnerable(state: WalletState, action: WalletAction): WalletState {
  const next: WalletState = {
    balance: state.balance,
    coupons: new Set(state.coupons),
    usedCoupons: new Set(state.usedCoupons),
  };
  if (action.type === "credit") {
    next.balance += action.amount;
    return next;
  }
  if (action.type === "spend") {
    next.balance -= action.amount;
    return next;
  }
  // redeem
  if (!next.coupons.has(action.coupon)) return next;
  // BUG: missing usedCoupons check / mark
  next.balance += action.amount;
  return next;
}

/** Patched: single-use coupons and non-negative balance guard. */
export function applyPatched(state: WalletState, action: WalletAction): WalletState {
  const next: WalletState = {
    balance: state.balance,
    coupons: new Set(state.coupons),
    usedCoupons: new Set(state.usedCoupons),
  };
  if (action.type === "credit") {
    next.balance += action.amount;
    return next;
  }
  if (action.type === "spend") {
    if (next.balance < action.amount) return state;
    next.balance -= action.amount;
    return next;
  }
  if (!next.coupons.has(action.coupon) || next.usedCoupons.has(action.coupon)) return next;
  next.usedCoupons.add(action.coupon);
  next.balance += action.amount;
  return next;
}

export function replayTrace(
  apply: (s: WalletState, a: WalletAction) => WalletState,
  actions: WalletAction[],
  initial = createWallet(0),
): WalletState {
  return actions.reduce((s, a) => apply(s, a), initial);
}
