/** Case 3 — Billing / discount / balance arithmetic. */
export interface Cart {
  price: number;
  qty: number;
  pctOff: number;
  flatOff: number;
}

/** Vulnerable: stacked % + flat can drive total <= 0. */
export function computeTotalVulnerable(cart: Cart): number {
  const afterPct = Math.floor((cart.price * cart.qty * (100 - cart.pctOff)) / 100);
  return afterPct - cart.flatOff;
}

/** Patched: clamp to at least 1 cent. */
export function computeTotalPatched(cart: Cart): number {
  const afterPct = Math.floor((cart.price * cart.qty * (100 - cart.pctOff)) / 100);
  const total = afterPct - cart.flatOff;
  return total <= 0 ? 1 : total;
}
