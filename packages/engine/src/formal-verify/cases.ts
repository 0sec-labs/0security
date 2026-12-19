/**
 * Bundled demo cases (security scenarios 1–7). They model and replay against example
 * handlers shipped in `__fixtures__/`, never against the user's code; `0 verify --demo` runs them.
 * Case 8 (safety/edge) is covered by unit tests with fake solvers.
 *
 * Replay rule: a counterexample is replayed exactly as the solver reported it. A witness
 * missing a value, or a trace without replayable steps, is a `replay_error`; the replay
 * never substitutes a known violating input.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CounterexampleTrace, CounterexampleWitness } from "../shared/formal-verify.js";
import type { ReplayResult } from "./replay-gate.js";
import { appendSmtAssertion } from "./refine.js";
import type { FormalCase } from "./types.js";
import {
  billingArithmeticSmt,
  jwtMiddlewareSmt,
  pathTraversalSmt,
  tenantIsolationSmt,
} from "./z3-templates.js";
import { allowResourcePatched, allowResourceVulnerable } from "./__fixtures__/handlers/tenant.js";
import { allowAdminPatched, allowAdminVulnerable } from "./__fixtures__/handlers/jwt-middleware.js";
import { computeTotalPatched, computeTotalVulnerable } from "./__fixtures__/handlers/billing.js";
import {
  allowReadPatched,
  allowReadVulnerable,
  concretePathFor,
  normalizePath,
} from "./__fixtures__/handlers/path-traversal.js";
import {
  applyPatched as walletPatched,
  applyVulnerable as walletVulnerable,
  createWallet,
  type WalletAction,
} from "./__fixtures__/handlers/wallet.js";
import {
  applyPatched as authPatched,
  applyVulnerable as authVulnerable,
  createAuth,
  type AuthAction,
} from "./__fixtures__/handlers/mfa-session.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Spec folders to search: next to this module (source and the engine build, which copies
 * `__fixtures__/specs`), and `formal-verify-specs/` next to the CLI bundle (`dist/0.js`).
 */
export function formalSpecDirs(): string[] {
  return [
    join(MODULE_DIR, "__fixtures__", "specs"),
    join(MODULE_DIR, "formal-verify-specs"),
    join(MODULE_DIR, "..", "formal-verify-specs"),
  ];
}

function isVulnerable(variant?: string): boolean {
  return variant !== "patched";
}

function asWitness(cex: CounterexampleWitness | CounterexampleTrace): CounterexampleWitness {
  if (cex.backend !== "z3") throw new Error("expected z3 witness");
  return cex;
}

function roleFrom(v: string | number | boolean): "admin" | "member" | "guest" {
  const s = String(v).toLowerCase();
  if (s.includes("admin")) return "admin";
  if (s.includes("guest")) return "guest";
  return "member";
}

function num(v: string | number | boolean): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  return undefined;
}

function bool(v: string | number | boolean): boolean | undefined {
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  return s === "true" ? true : s === "false" ? false : undefined;
}

/** The witness must carry every value the replay reads; nothing is filled in. */
function missingValues(w: CounterexampleWitness, keys: string[]): ReplayResult | undefined {
  const missing = keys.filter((k) => w.assignments[k] === undefined);
  return missing.length
    ? { outcome: "replay_error", reason: "witness_missing_values", detail: `solver witness has no value for: ${missing.join(", ")}` }
    : undefined;
}

function unreadable(name: string, value: unknown): ReplayResult {
  return { outcome: "replay_error", reason: "witness_value_unreadable", detail: `cannot read ${name}=${String(value)}` };
}

const NO_STEPS: ReplayResult = {
  outcome: "replay_error",
  reason: "trace_without_replayable_steps",
  detail: "the solver reported a violation but its trace has no steps that map to handler actions",
};

/** Case 1: tenant IDOR */
const tenantCase: FormalCase = {
  id: "tenant-idor",
  title: "Multi-tenant IDOR via scope=* RBAC bypass",
  description: "Non-admin in tenant A accesses tenant B when scope is *",
  kind: "smt",
  backend: "z3",
  invariant: "tenant_isolation",
  severity: "high",
  category: "broken-access-control",
  buildQuery({ timeoutMs, variant }) {
    const { source, getValues } = tenantIsolationSmt({ buggyAllow: isVulnerable(variant) });
    return { kind: "smt", source, timeoutMs, getValues };
  },
  replay(cex, ctx) {
    const w = asWitness(cex);
    const missing = missingValues(w, ["role", "caller_tenant", "resource_tenant", "scope"]);
    if (missing) return missing;
    const callerTenant = num(w.assignments.caller_tenant!);
    const resourceTenant = num(w.assignments.resource_tenant!);
    if (callerTenant === undefined) return unreadable("caller_tenant", w.assignments.caller_tenant);
    if (resourceTenant === undefined) return unreadable("resource_tenant", w.assignments.resource_tenant);
    const req = {
      role: roleFrom(w.assignments.role!),
      callerTenant,
      resourceTenant,
      scope: String(w.assignments.scope),
    };
    const allow = isVulnerable(ctx.variant) ? allowResourceVulnerable(req) : allowResourcePatched(req);
    const violates = allow && req.callerTenant !== req.resourceTenant && req.role !== "admin";
    return violates
      ? { outcome: "replay_confirmed", reason: "cross_tenant_allow", observations: { req, allow } }
      : { outcome: "spurious_model_mismatch", reason: "real_code_denied", observations: { req, allow } };
  },
};

/** Case 2: JWT middleware */
const jwtCase: FormalCase = {
  id: "jwt-middleware",
  title: "JWT role claim /admin path precedence bug",
  description: "Any role claim grants /admin when path prefix matches",
  kind: "smt",
  backend: "z3",
  invariant: "admin_requires_admin_role",
  severity: "high",
  category: "broken-access-control",
  buildQuery({ timeoutMs, variant }) {
    const { source, getValues } = jwtMiddlewareSmt({ buggyPrecedence: isVulnerable(variant) });
    return { kind: "smt", source, timeoutMs, getValues };
  },
  replay(cex, ctx) {
    const w = asWitness(cex);
    const missing = missingValues(w, ["path", "has_role_claim", "role_claim"]);
    if (missing) return missing;
    const hasRoleClaim = bool(w.assignments.has_role_claim!);
    if (hasRoleClaim === undefined) return unreadable("has_role_claim", w.assignments.has_role_claim);
    const req = {
      path: String(w.assignments.path),
      hasRoleClaim,
      roleClaim: String(w.assignments.role_claim),
    };
    const allow = isVulnerable(ctx.variant) ? allowAdminVulnerable(req) : allowAdminPatched(req);
    const violates = allow && req.roleClaim !== "admin";
    return violates
      ? { outcome: "replay_confirmed", reason: "non_admin_on_admin_route", observations: { req, allow } }
      : { outcome: "spurious_model_mismatch", reason: "real_code_denied", observations: { req, allow } };
  },
};

/** Case 3: billing arithmetic */
const billingCase: FormalCase = {
  id: "billing-arithmetic",
  title: "Stacked coupons drive cart total <= 0",
  description: "Percentage + flat discount underflow",
  kind: "smt",
  backend: "z3",
  invariant: "total_positive",
  severity: "medium",
  category: "business-logic",
  buildQuery({ timeoutMs, variant }) {
    const { source, getValues } = billingArithmeticSmt({ allowNegative: isVulnerable(variant) });
    return { kind: "smt", source, timeoutMs, getValues };
  },
  replay(cex, ctx) {
    const w = asWitness(cex);
    const keys = ["price", "qty", "pct_off", "flat_off"] as const;
    const missing = missingValues(w, [...keys]);
    if (missing) return missing;
    const values: Record<string, number> = {};
    for (const k of keys) {
      const n = num(w.assignments[k]!);
      if (n === undefined) return unreadable(k, w.assignments[k]);
      values[k] = n;
    }
    const cart = { price: values.price!, qty: values.qty!, pctOff: values.pct_off!, flatOff: values.flat_off! };
    const total = isVulnerable(ctx.variant) ? computeTotalVulnerable(cart) : computeTotalPatched(cart);
    return total <= 0
      ? { outcome: "replay_confirmed", reason: "non_positive_total", observations: { cart, total } }
      : { outcome: "spurious_model_mismatch", reason: "total_clamped", observations: { cart, total } };
  },
};

/** Case 4: path traversal */
const pathCase: FormalCase = {
  id: "path-traversal",
  title: "Prefix check on raw path vs normalized path",
  description: "Parser differential allows escape via ..",
  kind: "smt",
  backend: "z3",
  invariant: "safe_prefix_normalized",
  severity: "high",
  category: "path-traversal",
  buildQuery({ timeoutMs, variant }) {
    const { source, getValues } = pathTraversalSmt({ checkNormalized: !isVulnerable(variant) });
    return { kind: "smt", source, timeoutMs, getValues };
  },
  replay(cex, ctx) {
    const w = asWitness(cex);
    const missing = missingValues(w, ["raw", "normalized"]);
    if (missing) return missing;
    // Concretize the abstract (raw, normalized) pair the solver chose into a path with exactly
    // those classes; no matching path means the witness cannot be replayed.
    const raw = concretePathFor(String(w.assignments.raw), String(w.assignments.normalized));
    if (!raw) {
      return {
        outcome: "replay_error",
        reason: "no_concrete_path_for_witness",
        detail: `no concrete path has raw=${String(w.assignments.raw)} and normalized=${String(w.assignments.normalized)}`,
      };
    }
    const allow = isVulnerable(ctx.variant) ? allowReadVulnerable(raw) : allowReadPatched(raw);
    const norm = normalizePath(raw);
    const realViolation = allow && !norm.startsWith("/safe/");
    return realViolation
      ? { outcome: "replay_confirmed", reason: "escape_via_dotdot", observations: { raw, norm, allow } }
      : { outcome: "spurious_model_mismatch", reason: "path_denied_or_safe", observations: { raw, norm, allow } };
  },
};

export function loadSpec(name: string): string {
  for (const dir of formalSpecDirs()) {
    const file = join(dir, name);
    if (existsSync(file)) return readFileSync(file, "utf8");
  }
  throw new Error(`formal spec ${name} not found (looked in ${formalSpecDirs().join(", ")})`);
}

/** Action names the solver reported, without bookkeeping steps. */
function actionsFromTrace(trace: CounterexampleTrace): string[] {
  return trace.steps
    .map((s) => s.action)
    .filter((a): a is string => !!a && !/^(init|step|stutter)$/i.test(a));
}

/** Case 5: wallet double-spend */
const walletCase: FormalCase = {
  id: "wallet-double-spend",
  title: "Coupon double-redeem / balance invariant",
  description: "Multi-step coupon reuse violates single-use / bound",
  kind: "state-machine",
  backend: "quint",
  invariant: "SingleCouponValue",
  severity: "high",
  category: "business-logic",
  buildQuery({ timeoutMs, variant }) {
    const file = isVulnerable(variant) ? "wallet-vulnerable.qnt" : "wallet-patched.qnt";
    return {
      kind: "state-machine",
      inline: loadSpec(file),
      invariant: "SingleCouponValue",
      timeoutMs,
      maxSteps: 12,
    };
  },
  replay(cex, ctx) {
    if (cex.backend === "z3") {
      return { outcome: "replay_error", reason: "expected_trace" };
    }
    const named = actionsFromTrace(cex);
    const seq: WalletAction[] = [];
    for (const name of named) {
      const n = name.toLowerCase();
      if (n === "spend") seq.push({ type: "spend", amount: 5 });
      else if (n === "redeem") seq.push({ type: "redeem", coupon: "SAVE10", amount: 10 });
      else return { outcome: "replay_error", reason: "unknown_trace_action", detail: `no handler action for ${name}` };
    }
    // Infer redeems from Quint [State] balance increases when actions are unlabeled.
    if (seq.length === 0 && cex.steps.length >= 2) {
      for (let i = 1; i < cex.steps.length; i++) {
        const prev = Number(cex.steps[i - 1]!.state.balance ?? 0);
        const next = Number(cex.steps[i]!.state.balance ?? 0);
        if (next > prev) seq.push({ type: "redeem", coupon: "SAVE10", amount: next - prev });
        else if (next < prev) seq.push({ type: "spend", amount: prev - next });
      }
    }
    if (seq.length === 0) return NO_STEPS;
    const apply = isVulnerable(ctx.variant) ? walletVulnerable : walletPatched;
    let state = createWallet(0);
    for (const a of seq) state = apply(state, a);
    const violates = state.balance > 10;
    return violates
      ? { outcome: "replay_confirmed", reason: "coupon_reused", observations: { balance: state.balance, seq } }
      : { outcome: "spurious_model_mismatch", reason: "single_use_held", observations: { balance: state.balance, seq } };
  },
};

/** Case 6: MFA / invite session */
const mfaCase: FormalCase = {
  id: "mfa-session",
  title: "MFA / invite-revoke session bypass",
  description: "Out-of-order open_session skips MFA or uses revoked invite",
  kind: "state-machine",
  backend: "quint",
  invariant: "SafeSession",
  severity: "critical",
  category: "broken-authentication",
  buildQuery({ timeoutMs, variant }) {
    const file = isVulnerable(variant) ? "mfa-vulnerable.qnt" : "mfa-patched.qnt";
    return {
      kind: "state-machine",
      inline: loadSpec(file),
      invariant: "SafeSession",
      timeoutMs,
      maxSteps: 12,
    };
  },
  replay(cex, ctx) {
    if (cex.backend === "z3") return { outcome: "replay_error", reason: "expected_trace" };
    const names = actionsFromTrace(cex);
    const seq: AuthAction[] = [];
    for (const name of names) {
      const n = name.toLowerCase().replace(/[^a-z]/g, "");
      if (n === "revokeinvite" || n === "revoke") seq.push({ type: "revoke_invite" });
      else if (n === "mfa" || n === "passmfa") seq.push({ type: "mfa" });
      else if (n === "opensession") seq.push({ type: "open_session" });
      else if (n === "acceptinvite") seq.push({ type: "accept_invite" });
      else if (n === "password" || n === "loginpassword") seq.push({ type: "password" });
      else return { outcome: "replay_error", reason: "unknown_trace_action", detail: `no handler action for ${name}` };
    }
    // Infer from Quint state trace when actions are unlabeled.
    if (seq.length === 0 && cex.steps.length >= 2) {
      for (let i = 1; i < cex.steps.length; i++) {
        const prev = cex.steps[i - 1]!.state;
        const next = cex.steps[i]!.state;
        if (prev.inviteValid === true && next.inviteValid === false) seq.push({ type: "revoke_invite" });
        else if (String(next.phase) === "password_ok" && String(prev.phase) !== "password_ok") seq.push({ type: "password" });
        else if (next.mfaPassed === true && prev.mfaPassed !== true) seq.push({ type: "mfa" });
        else if (next.sessionOpen === true && prev.sessionOpen !== true) seq.push({ type: "open_session" });
      }
    }
    if (seq.length === 0) return NO_STEPS;
    const apply = isVulnerable(ctx.variant) ? authVulnerable : authPatched;
    const state = seq.reduce((s, a) => apply(s, a), createAuth(true));
    const violates = state.sessionOpen && !state.mfaPassed;
    return violates
      ? { outcome: "replay_confirmed", reason: "session_without_mfa", observations: { state, seq } }
      : { outcome: "spurious_model_mismatch", reason: "session_safe", observations: { state, seq } };
  },
};

/** Case 7: spurious rejection + refinement convergence */
const spuriousCase: FormalCase = {
  id: "spurious-refine",
  title: "Over-approximated model refined until UNSAT",
  description: "SAT witness that does not replay; refinement adds real allow predicate",
  kind: "smt",
  backend: "z3",
  invariant: "admin_only_access",
  severity: "info",
  category: "model-quality",
  buildQuery({ timeoutMs }) {
    // Over-approx: allow is always true — will SAT with non-admin, then fail replay.
    const source = `
(set-logic ALL)
(declare-datatypes () ((Role admin member guest)))
(declare-const role Role)
(declare-const allow Bool)
(assert allow)
(assert (not (= role admin)))
(check-sat)
(get-value (role allow))
`;
    return { kind: "smt", source, timeoutMs, getValues: ["role", "allow"] };
  },
  replay(cex) {
    const w = asWitness(cex);
    const role = roleFrom(w.assignments.role ?? "guest");
    // Real code: only admin allowed.
    const allow = role === "admin";
    return allow
      ? { outcome: "replay_confirmed", reason: "unexpected_admin_path", observations: { role, allow } }
      : { outcome: "spurious_model_mismatch", reason: "real_admin_only", observations: { role, allow } };
  },
  refinement: {
    refine({ query, iteration }) {
      // Iteration 0: pin allow to the real predicate (admin only) → next check UNSAT.
      if (iteration === 0) return appendSmtAssertion(query, "(= allow (= role admin))");
      return undefined;
    },
  },
};

export const BUILTIN_FORMAL_CASES: FormalCase[] = [
  tenantCase,
  jwtCase,
  billingCase,
  pathCase,
  walletCase,
  mfaCase,
  spuriousCase,
];

export function formalCasesById(ids?: string[]): FormalCase[] {
  if (!ids?.length) return BUILTIN_FORMAL_CASES;
  const set = new Set(ids);
  return BUILTIN_FORMAL_CASES.filter((c) => set.has(c.id));
}
