// ── PoC Step Graph (0#170) ──────────────────────────────────────────────
//
// Today, `Finding.evidence` is three free-text strings. Everything downstream
// that wants to *act* on the PoC — multi-frame screenshot rendering, behavioural
// re-verification (0#171), advisory rendering, machine-checkable
// verification specs — has to re-parse that prose.
//
// `pocSteps` formalises the proof-of-concept as an ordered list of named
// steps. Each step has a `kind` (setup / auth / prerequisite / exploit /
// verify), a one-line `summary` that captions the step in screenshots and
// advisories, an `action` (shell / http / docker / note), and an optional
// `expect` predicate that downstream executors check to decide pass/fail.
//
// The field is OPTIONAL and ADDITIVE. Existing findings produced before this
// type existed have `pocSteps === undefined` and continue to round-trip
// unchanged through every renderer, exporter, and the DB.

/** Stage of a PoC step in the discover → exploit → verify lifecycle. */
export type PocStepKind = "setup" | "auth" | "prerequisite" | "exploit" | "verify";

/**
 * Action of a PoC step. Discriminated union keyed on `type`. Exactly one
 * variant is set; downstream executors switch on `type` to dispatch.
 *
 * - `shell` — a command to run in a shell. `cwd` is optional and defaults to
 *   the executor's working directory.
 * - `http` — a single HTTP request. `headers`/`body` optional.
 * - `docker` — a docker run with image + args, used when the PoC needs a
 *   side-container (e.g. attacker-controlled HTTP listener).
 * - `note` — operator-narrated, non-executable step. Renders into screenshots
 *   and advisories but is skipped by the behavioural re-verify executor.
 */
export type PocStepAction =
  | { type: "shell"; cmd: string; cwd?: string }
  | {
      type: "http";
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: string;
    }
  | { type: "docker"; image: string; args: string[] }
  | { type: "note"; text: string };

/**
 * Predicate the behavioural re-verify executor checks after running an action.
 * If `expect` is undefined the step is treated as informational and any
 * non-throwing execution counts as pass.
 *
 * - `exit-zero` — process exited 0 (only meaningful for shell/docker).
 * - `http-status` — HTTP status equals the given code or is a member of the
 *   given set.
 * - `body-contains` — response body contains the given substring (HTTP) or
 *   stdout contains it (shell/docker).
 * - `body-matches` — response body matches the given regex pattern.
 * - `file-exists` — the named path exists after the step ran.
 */
export type PocStepExpect =
  | { type: "exit-zero" }
  | { type: "http-status"; status: number | number[] }
  | { type: "body-contains"; text: string }
  | { type: "body-matches"; pattern: string }
  | { type: "file-exists"; path: string };

export interface PocStep {
  /** Stable identifier — used by the screenshot renderer to name its output. */
  id: string;
  /** Lifecycle stage of this step. */
  kind: PocStepKind;
  /** One-line description shown as caption in screenshots and the advisory. */
  summary: string;
  /** How to execute this step. Exactly one variant set. */
  action: PocStepAction;
  /**
   * Optional predicate the re-verify executor checks. When present, the step
   * counts as pass only if the predicate is satisfied; otherwise the step is
   * informational.
   */
  expect?: PocStepExpect;
}

// ── Verification Spec (0#193) ───────────────────────
//
// A `VerificationSpec` is a *machine-executable* contract attached to a
// finding. It answers a single question: "is this finding still real?".
//
// The engine emits the spec when it produces a finding. Cloud (and OSS
// callers) can later evaluate it against a fresh checkout of the target
// repo to decide if the underlying vulnerability has been patched, partially
// fixed, or is still exploitable — without re-running the full LLM agent.
//
// The spec is split into two layers:
//
// 1. `code[]` — pure code-level predicates. Cheap, deterministic, no target
//    provisioning required. All predicates must pass for the finding to
//    still count as vulnerable. If any fails, surface as `partial-fix`.
//
// 2. `behavior` — optional behavioural predicate. Requires a provisioned
//    target. If present and its exploit predicate fails, the finding is
//    `fixed` regardless of what `code[]` says.
//
// The field is OPTIONAL and ADDITIVE on `Finding`. Existing findings produced
// before this type existed leave it undefined and continue to round-trip
// unchanged through every renderer, exporter, and the DB.

/**
 * Code-level predicate. Each variant is a discriminated union keyed on
 * `kind`. File-based variants use repo-relative paths (resolved against the
 * repoRoot the verifier is given). Patterns are JS regex source strings (so
 * they can be persisted as JSON and re-hydrated cleanly).
 *
 * - `file-contains` — file exists AND its contents match `pattern` (with
 *   optional regex `flags`). The vulnerable shape should still be present.
 * - `file-missing-pattern` — file exists AND its contents do NOT match
 *   `pattern`. Used to assert that a fix-marker (e.g. an `assertAdmin`
 *   call) is still absent.
 * - `file-exists` — file simply exists. Cheapest predicate; useful when the
 *   vulnerable file has a stable name but the shape is hard to pin
 *   with a single regex.
 * - `ast-shape` — tree-sitter query against the file's parsed AST.
 *   Stronger than regex but costs a tree-sitter dependency. Marked as
 *   not-yet-implemented in the OSS verifier; treated as "skipped" when
 *   evaluated, which is conservative (an unimplemented predicate cannot
 *   prove the finding is fixed).
 * - `git-diff-applies` — an evidence diff generated at `baseCommit` still
 *   applies cleanly to the repository HEAD. This proves source compatibility
 *   of the artifact, not runtime exploitability.
 */
export type VerificationCodePredicate =
  | { kind: "file-contains"; file: string; pattern: string; flags?: string }
  | { kind: "file-missing-pattern"; file: string; pattern: string; flags?: string }
  | { kind: "file-exists"; file: string }
  | { kind: "ast-shape"; file: string; query: string }
  | { kind: "git-diff-applies"; baseCommit: string; diff: string };

/**
 * Behavioural predicate — a single HTTP step the verifier should replay
 * against a provisioned target. `expect` is one of:
 *
 * - `"success"` — any 2xx is fine.
 * - `"forbidden"` — the request is expected to be rejected (4xx, typically
 *   401/403). When the finding is "still vulnerable" the actual response
 *   is a `success`, so a `forbidden` here is the *fix marker*: if the
 *   target is forbidden, the exploit no longer works.
 * - `{ status: number }` — exact status code match.
 *
 * The runtime executor that consumes this is OUT OF SCOPE for the OSS
 * verifier in 0#193 — code predicates only. The shape is recorded
 * here so cloud's canary watcher can dispatch it later.
 */
export interface VerificationBehaviorStep {
  method: string;
  path: string;
  body?: unknown;
  expect: "success" | "forbidden" | { status: number };
}

export interface VerificationBehavior {
  steps: VerificationBehaviorStep[];
}

export interface VerificationSpec {
  /**
   * Code-level predicates that must all be true for the finding to remain
   * vulnerable. `git-diff-applies` is an artifact-compatibility receipt, not
   * a vulnerability signal, so it must accompany at least one other code or
   * behavioural predicate before a verifier can report a positive verdict.
   * Empty array is permitted (means "no code-level signal"; verifier returns
   * inconclusive when there is also no `behavior`).
   */
  code: VerificationCodePredicate[];
  /** Optional behavioural predicate. Requires target provisioning. */
  behavior?: VerificationBehavior;
}
