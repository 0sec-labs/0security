/**
 * SMT-LIB2 helpers/templates for common security invariants.
 * Callers still supply the concrete policy predicates under test.
 */

/** Wrap a body that asserts a security violation under declared consts. */
export function smtRefutationScript(parts: {
  declarations: string;
  /** Facts about the policy / buggy predicate under test. */
  model: string;
  /** Assert that the security invariant is violated. */
  violation: string;
  getValues?: string[];
}): string {
  const values = parts.getValues?.length ? `(get-value (${parts.getValues.join(" ")}))\n` : "(get-model)\n";
  return [
    "(set-logic ALL)",
    parts.declarations.trim(),
    parts.model.trim(),
    `(assert ${parts.violation.trim()})`,
    "(check-sat)",
    values,
  ].join("\n");
}

/** Multi-tenant IDOR: non-admin in tenant A accessing tenant B resource. */
export function tenantIsolationSmt(options: {
  /** True when the buggy allow predicate is used (vulnerable model). */
  buggyAllow: boolean;
}): { source: string; getValues: string[] } {
  // Vulnerable: allow when role=admin OR resource.tenant == caller.tenant OR
  // (role=member AND scope="*") — the scope="*" branch ignores tenant.
  // Patched: allow only admin OR matching tenant.
  const allowPred = options.buggyAllow
    ? `(or (= role admin) (= resource_tenant caller_tenant) (and (= role member) (= scope "*")))`
    : `(or (= role admin) (= resource_tenant caller_tenant))`;
  const source = smtRefutationScript({
    declarations: `
(declare-datatypes () ((Role admin member guest)))
(declare-const role Role)
(declare-const caller_tenant Int)
(declare-const resource_tenant Int)
(declare-const scope String)
(define-fun allow () Bool ${allowPred})
`,
    model: `
(assert (not (= role admin)))
(assert (>= caller_tenant 0))
(assert (>= resource_tenant 0))
`,
    violation: `(and allow (not (= caller_tenant resource_tenant)))`,
    getValues: ["role", "caller_tenant", "resource_tenant", "scope", "allow"],
  });
  return { source, getValues: ["role", "caller_tenant", "resource_tenant", "scope", "allow"] };
}

/** JWT / middleware precedence: claim vs path-prefix check order. */
export function jwtMiddlewareSmt(options: { buggyPrecedence: boolean }): { source: string; getValues: string[] } {
  // Vulnerable: path starts with /admin is enough if claim "role" exists (any role).
  // Patched: requires claim role == "admin" AND path under /admin.
  const allowPred = options.buggyPrecedence
    ? `(and has_role_claim (str.prefixof "/admin" path))`
    : `(and has_role_claim (= role_claim "admin") (str.prefixof "/admin" path))`;
  const source = smtRefutationScript({
    declarations: `
(declare-const path String)
(declare-const has_role_claim Bool)
(declare-const role_claim String)
(define-fun allow_admin () Bool ${allowPred})
`,
    model: `
(assert has_role_claim)
(assert (str.prefixof "/admin" path))
(assert (>= (str.len path) 6))
`,
    violation: `(and allow_admin (not (= role_claim "admin")))`,
    getValues: ["path", "has_role_claim", "role_claim", "allow_admin"],
  });
  return { source, getValues: ["path", "has_role_claim", "role_claim", "allow_admin"] };
}

/** Billing: stacked coupons can drive total <= 0. */
export function billingArithmeticSmt(options: { allowNegative: boolean }): { source: string; getValues: string[] } {
  // price, qty, pct_off (0-100), flat_off (cents). Vulnerable: apply both then floor.
  // Patched: clamp total to >= 1 after discounts.
  const totalExpr = `(div (* (* price qty) (- 100 pct_off)) 100)`;
  const afterFlat = `(- ${totalExpr} flat_off)`;
  const finalTotal = options.allowNegative ? afterFlat : `(ite (<= ${afterFlat} 0) 1 ${afterFlat})`;
  const source = smtRefutationScript({
    declarations: `
(declare-const price Int)
(declare-const qty Int)
(declare-const pct_off Int)
(declare-const flat_off Int)
(define-fun total () Int ${finalTotal})
`,
    model: `
(assert (> price 0))
(assert (> qty 0))
(assert (>= pct_off 0))
(assert (<= pct_off 100))
(assert (>= flat_off 0))
(assert (<= price 100000))
(assert (<= qty 100))
(assert (<= flat_off 100000))
`,
    violation: `(<= total 0)`,
    getValues: ["price", "qty", "pct_off", "flat_off", "total"],
  });
  return { source, getValues: ["price", "qty", "pct_off", "flat_off", "total"] };
}

/** Path traversal: prefix check on raw path vs normalized path. */
export function pathTraversalSmt(options: { checkNormalized: boolean }): { source: string; getValues: string[] } {
  // We model a finite set of paths as enums for decidability without full string solvers.
  // Vulnerable: starts_with(raw, "/safe/") ; Patched: starts_with(normalized, "/safe/").
  const checked = options.checkNormalized ? "normalized" : "raw";
  const source = smtRefutationScript({
    declarations: `
(declare-datatypes () ((Path p_safe p_escape p_other)))
(declare-const raw Path)
(declare-const normalized Path)
(define-fun under_safe ((p Path)) Bool (= p p_safe))
(define-fun allow () Bool (under_safe ${checked}))
`,
    model: `
; Escape: raw looks safe-prefixed in the buggy checker mapping, but normalizes outside.
(assert (= raw p_safe))
(assert (= normalized p_escape))
`,
    violation: `(and allow (not (under_safe normalized)))`,
    getValues: ["raw", "normalized", "allow"],
  });
  return { source, getValues: ["raw", "normalized", "allow"] };
}
